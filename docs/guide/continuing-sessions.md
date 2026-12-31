# Continuing sessions

![Continue in New Session with Tool or Model: choosing Claude Code CLI, Claude Code Chat, GitHub Copilot CLI or VS Code Chat for the new session](../images/continue.png)

You'll find these actions on each card in the sidebar (hover it, or right-click it) and at the top of each transcript. This page describes how they work for Claude Code sessions; [Copilot CLI and VS Code Chat sessions](copilot-and-vscode-chat.md#resume-and-continue) work much the same way.

## Resume

**Resume** (▶) opens `claude --resume <id>` in a terminal tab beside your editor, in the session's project folder. If the session is already open, its terminal is focused instead. `claudeSessions.terminalLocation` puts the terminal in the bottom panel instead of an editor tab, and `claudeSessions.claudeCommand` sets the command used to launch Claude Code.

### A session that is live somewhere else

If a session is live in another Claude Code process, a second process on it would fork its log. So **Resume**, **Open in Claude Code Chat**, **Chat here** and sending to the CLI first show a warning that names what is still running there. Choose the button that ends in **Anyway** (for example **Resume Anyway**) to go ahead. The first button (**Don't Resume**, say) and Cancel do nothing.

**Continue in New Session** doesn't ask, because it starts a separate session.

## Continue in New Session

**Continue in New Session** (⮕) starts a fresh session with a handoff of where the old one stopped. Use it when a session has grown too long to keep working in.

The handoff includes:

- your last request and Claude's last reply;
- the files it edited and read (an edit you denied, or one that failed, doesn't count);
- any open to-dos, from the same list **Session details** shows;
- the MCP servers whose tools it called and, for a Claude Code or Copilot CLI session, the skills it loaded (a skill that failed to load, or was refused, isn't listed);
- the current `git status`;
- the folder the session ran in, and the path to the old transcript.

If you asked the old session to write a handoff (for example "save a handoff.md for this session", or a handoff skill), the new prompt opens with where it was saved, including any copies, and tells Claude to read it first. Claude is asked to summarize and wait for your instruction before changing anything.

A new Claude Code session, in a Chat here tab or the CLI, is named **Continued:** followed by the old session's title, and the sidebar and its tab show that name. Continuing a session that was itself continued keeps one "Continued:".

### Where it opens

By default, **Continue in New Session** opens the new session in a [Chat here](chat-here.md) tab, whatever tool the old session was in. The tab opens in the session's folder and is sent the handoff at once, so the new Claude Code session starts straight away. It takes one click: there's no agent step, so the new session starts with no agent. To pick one, use [**Continue in New Session with Tool or Model…**](#in-another-tool-or-with-another-model). This applies to the button on a card and in a transcript's top bar, the card's right-click menu, and the button on the note `/clear` shows in [Chat here](chat-here.md#clear).

To have it continue in the session's own tool instead, as earlier versions did, set `claudeSessions.continueInNewSessionTarget` to `sameTool`. A Claude Code session then continues in the Claude Code CLI in a terminal, a Copilot CLI session in the Copilot CLI, and a VS Code chat in a new VS Code chat. The buttons' tooltips say which one they open. If the tab can't start the Claude Code executable from here, because it isn't found, `claudeSessions.claudeCommand` isn't an executable, or, on Windows, only an npm `.cmd` script is installed, its error names this setting. Other start errors, such as a folder that no longer exists, don't.

### In another tool, or with another model

**Continue in New Session with Tool or Model…** does the same, but first asks where the new session runs:

- the Claude Code CLI;
- Claude Code Chat (the Claude Code extension's chat tab, offered when that extension is installed);
- Chat here (a new Claude Code session in a SessionsAI tab, for a session from any tool);
- GitHub Copilot CLI;
- VS Code Chat.

For a CLI it then asks which model and effort level to use, instead of that CLI's settings. A model name you type for GitHub Copilot CLI, here or in **Send with a model and effort…**, may only have letters, digits, `.`, `_` and `-`, up to 100 characters, since it is typed into a terminal; the box tells you when it has anything else. GitHub Copilot CLI offers its own effort levels, which include None and Minimal. Its `auto` model takes no effort level, so typing `auto` skips the effort step. A CLI then asks which [agent](#pick-an-agent) to start as. If your Copilot CLI is set to Auto and you pick Default for the model, keep Default for the effort too, or Copilot CLI stops at once with an error. The two chats open with the handoff in the input box, so you can pick a model there and press Enter. This also lets you move work between tools, for example from a Copilot chat to Claude Code.

GitHub Copilot CLI gets the handoff in a file in your temporary folder, and the line typed into its terminal names that folder. So does a message you send to a Copilot CLI session when it is long or has any character a shell could act on, such as quotes, `/`, `!`, `\`, `$`, `%`, `&` or a line break (only letters, digits, spaces and `. , : ; ? - _ ( ) [ ] @ # + = ~ '` go on the line itself, and on Windows a message with no space goes in a file when it has any of `( ) , ; =`; if [`copilot` is a script of your own](#when-copilot-is-a-script), only a message of one word goes on the line), unless the session is still open in a terminal, where the message goes to the clipboard instead. If the temporary folder's path has a character a shell could act on, such as `$`, `%`, `!` or `&`, nothing starts and an error names the character. The folder comes from the `TEMP` and `TMP` environment variables (`TMPDIR` on macOS and Linux); pointing them at a folder whose path has only letters, digits, spaces and `. - _ ( )` fixes it.

**Chat here** opens a new tab, as [New Session, Chat Here](chat-here.md#start-a-new-session-here) does, and sends it the handoff at once: the new session starts, and Claude summarizes and waits. It runs in the session's folder. If that folder no longer exists, you get the same warning as for the CLI, and the tab uses your workspace folder (or asks for one when several or none are open). A session that never had a folder, such as a VS Code chat from a window with no folder open, gets no warning: the tab just uses your workspace folder, or asks. If the folder or your `~/.claude/agents/` has agents, it asks which one to start as first. There's no model or effort step, because the tab has its own pickers. Cancelling any step opens nothing.

Find it in a card's right-click menu, or click the ⌄ next to **Continue in new session** in a transcript. In a transcript, that menu also has the [copy and reveal entries](#copy-the-resume-command-or-the-log) and, for a Claude Code session whose cache is still warm, [**Keep prompt cache warm…**](usage-and-cost.md#keep-the-prompt-cache-warm).

### VS Code Chat and the session's folder

A VS Code chat works in the folders open in its window, not in the folder the session ran in. So when that folder isn't open in this window, nothing is sent: the handoff, with your message at its end if you typed one, waits in the new chat's input box, and a notice names the folder. To work there, open that folder in VS Code and continue the session from that window. To go on in this window's folder, press Enter in the chat.

A message you typed stays in the transcript's message box as well, and the transcript tab stays open. So you still have it if the chat's box turns out empty: VS Code before 1.151 can clear that box while it loads an earlier chat. The cursor is back in the transcript's box then, so click in the chat's box before you press Enter there. Once you've sent the message from the chat, close the transcript tab or clear its box.

The folder counts as open when it is one of the window's folders or is inside one. That includes a Git worktree inside the open repository, though the chat still works from the folder that is open. A session with no known folder, such as a chat from a window with no folder or with several, counts as open anywhere, so your message is sent.

The handoff goes in a new chat. If the chat that was showing had messages, text you hadn't sent stays with it, and you'll find it when you go back to that chat. If it had none, VS Code drops it along with that text, so copy anything you want to keep first.

### Pick an agent

A new Claude Code CLI session (from **Continue in New Session with Tool or Model…** or **Send with a model and effort…**) also asks which agent to start as: none, one from the session folder's `.claude/agents/` or your `~/.claude/agents/`, or any name you type. It is passed as `claude --agent <name>`.

Resuming doesn't ask, because Claude Code ignores `--agent` with `--resume`.

#### For GitHub Copilot CLI

A new Copilot CLI session asks the same, and passes your choice as `copilot --agent <name>`. The list has the agents Copilot CLI itself finds, and each row says where its file is:

- **personal agent**: your own, in `~/.copilot/agents/` (or `agents` in the folder `COPILOT_HOME` names, in your environment or in VS Code's terminal settings, which can also give the terminal another home folder);
- **.github/agents** and **.claude/agents**: the project's, from the session's folder and its parent folders, up to the top of the repository.

An agent goes by its file's name here, not by the `name:` inside it: `docs.agent.md` and `docs.md` are both `docs`. If several files have the same name, Copilot CLI uses the personal one first, then `.github/agents`, then `.claude/agents`.

**Agents written for Claude Code** are in the list too, with a note, unless their `tools:` also names a tool the way Copilot CLI does. The ones [Add Agents](agent-vault.md#the-agents-in-github-copilot-cli) writes do, and work in both. The ones with the note start and follow their instructions, but Copilot CLI has other names for some tools and models, and drops the ones it doesn't know without saying so in the session. For example, on Windows an agent whose `tools:` has `Bash` gets no terminal, and MCP tools written as `mcp__server__tool` are missing. To use such an agent fully, add Copilot CLI's names to its `tools:` as well, such as `shell` and `server/tool`: Claude Code ignores them. Or put a version for Copilot CLI in `~/.copilot/agents/` under the same file name. Copilot CLI prefers it, and Claude Code doesn't read that folder.

An agent isn't listed when its file says `user-invocable: false`, when Copilot CLI couldn't load it (it needs a `description:`, in quotes if there is a colon and a space in it), or when a plugin or your organization provides it. It also isn't listed when it is a personal one and SessionsAI can't tell which folder the terminal's `COPILOT_HOME` or home folder is, for example because the setting has `${userHome}` in it; the list says so then. Use a full path, or `${env:NAME}`. You can still type the name of any agent. The box warns you about a name it didn't find, because Copilot CLI doesn't stop at one it doesn't know: it sends your message without an agent. A name may only have letters, digits, spaces and `. _ - :`, up to 100 characters, since it is typed into a terminal. If [`copilot` is a script of your own](#when-copilot-is-a-script), it can't have a space.

**Send with a model and effort…** also asks when it resumes a Copilot CLI session. **Keep the session's agent**, the first row, changes nothing. Pick another agent and the session goes on as that one, also when you resume it later. You can switch agents this way, but you can't take the agent off a session: for that, start a new session with **Default (no agent)**.

## Start a new session

**New Claude Code Session…** (+ at the top of the sidebar, or the Command Palette) starts a blank session. Pick the folder (a workspace folder, or any folder), then the model, effort and agent, and `claude` opens in a terminal there with those as `--model`, `--effort` and `--agent`. You can also type the name of an agent it doesn't find.

To start one in a SessionsAI tab instead, use **New Session, Chat Here** (see [Chat here](chat-here.md#start-a-new-session-here)).

## When `claude` is a script on Windows

An npm install of Claude Code on Windows puts a script, `claude.cmd`, on your PATH instead of `claude.exe`. Windows reads everything given to such a script as a command line, so an `&`, a `%` or a line break in a message could cut it short or run part of it. SessionsAI avoids that whenever it starts Claude Code in a terminal with a message, a name or options: **Continue in New Session**, a message you send to the CLI, **New Claude Code Session…**, **Continue in terminal** and **Start a Worker**.

- **The script npm installs:** SessionsAI starts the program the script names, directly. Everything arrives as you wrote it, except that [a single word gets a space after it](#what-happens-when-you-send).
- **Another script like npm's:** one that npm or pnpm wrote, or one of your own that only starts a program with `%*` last on the line, such as `@"C:\Tools\claude.exe" %*`. The program can also be `node.exe` with a file to run, but not PowerShell or another shell. A short, plain message is passed as it is. Any other goes in a file, in a new folder under `claude-sessions-handoffs` in your temporary folder, and Claude Code is told to read it. The session may read that folder, which holds nothing else, without asking you, and a notification names the file. A slash command in such a message isn't run as one. The session's name loses the characters Windows could act on.
- **Any other script:** a `.cmd` or `.bat` you wrote yourself that does more than that or uses PowerShell, or `npx claude` or `cmd /c claude`. It may put quotes of its own round what it is given, or hand it to a shell, and then part of a message could run as a command. So a message goes in a file in the same way, even a single word such as `continue`. Only a plain one with no spaces that can't be the name of a Claude Code command, such as `2` or `ok.`, is passed as it is. The session's name gets dashes for its spaces, as in `Continued-Fix-the-login`. An agent or a model with a space in its name can't be used.

  Some of these scripts can't pass on the sentence that tells Claude Code which file to read. Examples are one that checks each argument in a loop with `if "%1"==""`, one that compares `"%*"`, one that passes on `%~1 %~2` or only the first few arguments, and one that hands `%*` to PowerShell. Claude Code then doesn't start, or gets the sentence in pieces or not at all. If that happens, set `claudeSessions.claudeCommand` to the full path of `claude.exe`, as described below.

An agent, a model or a folder path has to arrive exactly. If one has a character Windows could act on, nothing starts, and an error says which one. Through a script of the last kind, that includes a folder path with a bracket, a `,`, `;` or `=`, or with a space and one of the words `EQU`, `NEQ`, `LSS`, `LEQ`, `GTR` and `GEQ`. If it is the path of the [agent vault](agent-vault.md) server's file, the session starts without that server, and a warning says so.

When `claudeSessions.claudeCommand` names the script with a VS Code variable, such as `${env:MY_CLAUDE}`, all of this holds for the file it stands for, except that an agent or a model may have a space in its name through any script, and the script's own path may have most characters. An error says so when Windows would not run that script: when its path has two `%`, or has no space but an `&`, `^`, `(`, `,`, `;` or `=`. Through npm's own script, an `&` or `^` in a path with a space doesn't work either.

To see which you have, run `where.exe claude` in a terminal: the first line that ends in `.exe`, `.cmd` or `.bat` is the one that runs. To avoid all of this, set `claudeSessions.claudeCommand` to the full path of `claude.exe`. In an npm install it is `node_modules\@anthropic-ai\claude-code\bin\claude.exe`, in the folder `npm prefix -g` prints.

### When `copilot` is a script

GitHub Copilot CLI's command is typed into your terminal, so your shell picks the file that runs. SessionsAI looks for `copilot` on your PATH and in the session's folder. If it finds `copilot.exe`, or the script npm or pnpm installs, and no `.cmd` or `.bat` by that name of another kind, nothing changes. Otherwise it is careful in much the same way as for **any other script** above:

- A message you send goes in a file unless it is one word, and Copilot CLI is told to read it.
- The session's name gets dashes for its spaces.
- If the path of your temporary folder has one of the characters or words above, nothing starts, and an error says so.

This is for you if you wrote your own `copilot.cmd`, or if `claudeSessions.copilotCommand` is something like `npx copilot` or `cmd /c copilot`. To avoid it, set `claudeSessions.copilotCommand` to the full path of `copilot.exe`. Pick one with no space in it, since your shell reads the command as it is. A setting that names npm's `copilot.ps1` gets the list above too, because SessionsAI doesn't look into a `.ps1`. Use `copilot`, or the path of the `copilot.cmd` beside it, instead.

**One case SessionsAI can't see:** a script of your own that only your terminal knows about, while SessionsAI also finds a normal `copilot`. That is so when an alias, a function or your shell's profile points to the script, when VS Code's terminal settings or another extension add its folder to the PATH, or when a `.ps1` or shell script starts it. A message or a session's name could then still run a command through it, if the script puts quotes of its own round what it is given or hands it to a shell. To rule that out, set `claudeSessions.copilotCommand` to the full path of the `.exe`. Or make the script a single line that starts the program with `%*` last, such as `@"C:\Tools\copilot.exe" %*`. The program can also be `node.exe` with a file to run. The script may do nothing else with what it is given: another line that uses `%1`, such as `if "%1"=="" goto run`, can still let text run as a command. A script that hands `%*` to PowerShell or another shell isn't safe, however you write it.

## Open in Claude Code Chat

**Open in Claude Code Chat** reopens the session in the chat panel of the official Claude Code extension, if you have it installed. In a transcript, the button reads **Open in chat**.

## Copy the resume command or the log

- **Copy Resume Command** copies the line that resumes the session in a terminal of your own, such as `cd "<folder>" && claude --resume <id>` (or the Copilot CLI one). It runs with your own Claude Code or Copilot CLI config, without the [agent vault server](agent-vault.md) SessionsAI gives the sessions it starts. If the folder's path has a character a shell could act on, such as `$` or `!`, the command is copied without the `cd`, and a message says so. Go to the folder yourself before you paste it.
- **Copy Log Path** copies the full path of the session's log file.
- **Reveal Log in File Explorer** shows that file in your system's file manager.

All three are in a card's right-click menu and in the ⌄ next to **Continue in new session** in a transcript. VS Code Chat sessions have no resume command, so they offer only the two log entries.

## Reply from the transcript

![The message box at the bottom of a transcript, with its menu open: send to this session or a new one, in Chat here, the Claude Code CLI or chat, Copilot CLI or VS Code Chat](../images/reply.png)

At the bottom of every transcript there's a message box. Type what you want next and press Enter (Shift+Enter adds a line). The line under the box always says what will happen.

### This session or a new one

- Normally your message goes to **this session**: it resumes in the Claude Code CLI (or Copilot CLI) with your message sent straight away.
- When resuming isn't a good idea, it starts **a new session with a handoff** instead, and the handoff ends with your message rather than asking Claude to wait.

That happens when the session's prompt cache has expired and its context holds 100k tokens or more, because resuming then pays to cache the whole conversation again while a handoff starts small, or when its context is 80% full or more. While the cache is still warm, or the conversation is smaller, resuming is the cheaper way on, so that's the default. A session you [keep warm](usage-and-cost.md#keep-the-prompt-cache-warm) counts as warm until its last refresh lapses.

VS Code Chat can't take a message into an existing chat, so a VS Code Chat session always gets a handoff.

For a Claude Code or Copilot CLI session, the box starts on **Chat here**, which keeps the conversation in the tab. See [Chat here](chat-here.md).

### The Send menu

The ⌃ next to **Send** changes both: this session or a new one, and which tool (Chat here, the Claude Code CLI, the Claude Code chat, New Chat here session, GitHub Copilot CLI or VS Code Chat). **Send with a model and effort…** asks for those first, for the CLIs. The tool you pick is remembered for that kind of session.

**New Chat here session** is always a new Claude Code session with a handoff, in a tab of its own, whichever tool the session came from. Use **Chat here** to carry on in this same session.

### What happens when you send

The CLIs and a new Chat here session send your message at once. So does VS Code Chat, when the session's folder [is open in this window](#vs-code-chat-and-the-sessions-folder). The Claude Code chat can only put it in its input box, so press Enter there.

Once your message is sent, or is in the Claude Code chat's input box, the transcript tab closes, as it does after **Resume** (see `claudeSessions.closeTranscriptOnResume`). If a message for VS Code Chat is left unsent, or a send fails, the tab stays open with your message still in its box. To move a Claude Code or Copilot CLI session to a terminal and keep its tab, use **Continue in terminal** in the same menu instead; see [Step out to a terminal and back](chat-here.md#step-out-to-a-terminal-and-back). If the session is already running in one of SessionsAI's terminals, that terminal comes forward and your message is copied to the clipboard to paste there.

A message to the Claude Code CLI goes on the command line that starts it, so two kinds of message are passed a little differently:

- **A single word**, such as `update` or `stop`, gets a space after it. Without it, Claude Code would run its own command of that name instead of reading your message.
- **A message that starts with a dash**, such as a list, goes after a `--`, so that Claude Code doesn't read it as an option. It also ignores any option after the `--`. So if `claude` is a wrapper script of your own that adds options at the end, such as `claude "$@" --permission-mode plan`, those options don't apply for such a message. Put them before `"$@"` instead.

A second message typed and sent before the first has gone isn't queued behind it: it stays in the box, with a note that it wasn't sent, since the tab may close as the first one goes.

An unsent message stays in the box when you reload the transcript.
