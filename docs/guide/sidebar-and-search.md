# The sidebar and search

Click the **SessionsAI** icon in the Activity Bar to open the sidebar. It lists every session on your machine, across every project, and refreshes on its own as sessions change. Everything follows your VS Code color theme.

![Searching sessions for "rate limit": the matching passage under each card, and the first result open at its match](../images/search.png)

## Session cards

Each session gets a card with:

- its title and your latest prompt;
- when it happened (hover for the full date and time);
- the git branch;
- the agent it ran as, for a session started with `claude --agent` (also shown in its transcript and on the Overview);
- how many prompts it has (hover to see how many messages came from other Claude sessions);
- where it came from, for [a fork](#forked-sessions) of another session;
- badges for subagents and pull requests (click the pull request badge to open it);
- what it cost, plus a couple of [usage badges](usage-and-cost.md#usage-on-the-sidebar-cards) when they're worth knowing about.

A pulsing green dot marks sessions that were active in the last few minutes.

A Claude Code session that is open in another Claude Code process right now, such as a terminal, gets a **Live in a terminal · idle** or **· working** tag. The wording follows where it runs. Its transcript then shows [a notice above the message box](transcripts.md#sessions-that-are-still-running) with what is still running in it.

### Forked sessions

A fork is a copy of a session that carries on by itself, made with [**Fork Session**](chat-here.md#fork-a-session) or `claude --fork-session`. It starts with everything said in the original up to then, so the two can look like the same session twice. A Claude Code session that was forked has a **Forked from *title*** label on its card and in its transcript's header, naming the session it came from. A long title is cut short; hover to read all of it. Click the label to open the original's transcript.

- **Forked, original gone** means the session is a fork, but the original's log was deleted or isn't in the sessions folder, so there is nothing to open.
- A fork of a fork names the fork it was made from, not the first session.
- A session you start with `/clear` in a fork is new and empty, so it isn't called a fork.
- The original's [Session details](transcripts.md#session-details) lists its forks.
- The fork's transcript shows the [subagents](transcripts.md#subagents) the original ran before it, and **Open run** opens them, as long as the original is there. Claude Code keeps their logs with the original only.
- An [agent vault](agent-vault.md) item the original worked on isn't shown as the fork's, unless the fork works on it too or runs on the item's branch. If the original is gone, SessionsAI can't tell whose work it was, so the fork shows it.
- The label comes from what Claude Code wrote in the fork's log. Older versions of Claude Code (2.1.296, for example) didn't record it, so their forks have no label.

What a fork's cost includes, and how the Overview counts it, is under [the Overview](usage-and-cost.md#the-overview).

### Agent-team sessions

Sessions from an agent team often all carry the agent's name (several called "Project Lead", say). When a session's name is its agent's name and it has received a message from another Claude session, its title adds what it was about, as **Project Lead — *topic***. The topic is Claude Code's own title for the session, or else its first prompt, or else the first message it received. A session with no prompt or title of its own, only a message from another session, is titled with the sender's name and that message.

## Grouping and filters

- **Projects** groups sessions by folder, and each project gets its own colored avatar. **Recent** groups them by date (Today, Yesterday, Previous 7 Days, and so on). Click a group's header to collapse it. A search opens every group; one you collapse during it stays collapsed until the search ends, and then your groups are as they were.
- **Workspace** shows only the sessions started in the folders you have open in this window.
- **Source chips** under the search box filter by tool (Claude Code, Copilot CLI, VS Code Chat). See [Copilot CLI and VS Code Chat](copilot-and-vscode-chat.md#source-chips).

The sidebar's `…` menu starts with **New Session, Chat Here (GitHub Copilot CLI)**, which starts a blank Copilot CLI session in a SessionsAI tab (see [Chat here](chat-here.md#a-new-github-copilot-cli-session)). It then has the same choices: **Group by Project**, **Group by Date**, **Show Only Current Workspace** and **Show All Projects**. They set `claudeSessions.groupBy` and `claudeSessions.currentWorkspaceOnly`, so the choice holds for new windows too. At the end of the menu, **Settings** opens SessionsAI's settings, and **Permission Mode for New Chats…** picks the mode a new Chat here chat starts in (see [Chat here](chat-here.md#permission-modes-and-cards)).

## Buttons at the top of the sidebar

| Button | What it does |
| --- | --- |
| **+** | **New Claude Code Session…**: start a blank session in a terminal. See [Continuing sessions](continuing-sessions.md#start-a-new-session). |
| Speech bubble | **New Session, Chat Here (Claude Code)**: start a blank session in a SessionsAI tab. See [Chat here](chat-here.md#start-a-new-session-here). |
| Dashboard | **Open Overview**. See [the Overview](usage-and-cost.md#the-overview). |
| Search | **Focus Session Search**: put the cursor in the search box. |
| Refresh | **Refresh**: read the session logs again. |

## Acting on a session

Hover a card for quick actions: resume, continue in a new session, open in Claude Code chat, read the transcript, or copy the session ID.

Tooltips, here and in transcripts and the Overview, work like VS Code's own. One opens below what you point at, after the delay in VS Code's `workbench.hover.delay` setting, and stays where it is while the pointer is on that item or on the tooltip, so you can move the pointer off the text to read all of it. Moving to a button with Tab or the arrow keys shows its tooltip too, and Escape closes it. Closing a list with Escape, such as a Chat here picker's, puts you back on its button without opening its tooltip, and a tooltip closes when what it belongs to moves.

Right-click a card for everything:

| Entry | What it does |
| --- | --- |
| **Resume Session** | Resume it in a terminal. See [Continuing sessions](continuing-sessions.md#resume). |
| **Continue in New Session** | Start a fresh session with a handoff of where this one stopped. |
| **Continue in New Session with Tool or Model…** | The same, in a tool, model, effort or agent you pick. |
| **Fork Session** | Claude Code sessions: a copy of the session to carry on in, in a new tab. See [Fork a session](chat-here.md#fork-a-session). |
| **Open in Claude Code Chat** | Claude Code sessions, when the Claude Code extension is installed. |
| **Open Transcript** | Read it in the shared preview tab. |
| **Open Transcript in New Tab** | Read it in a tab of its own. |
| **Open Pull Request** | Sessions that opened a pull request. |
| **Keep Prompt Cache Warm…** / **Stop Keeping Warm** | Claude Code sessions whose cache is still warm. See [Keep warm](usage-and-cost.md#keep-the-prompt-cache-warm). |
| **Rename Session…** | Claude Code and GitHub Copilot CLI sessions. See below. |
| **Open Raw Log** | Open the session's log file in an editor. |
| **Copy Session ID** | |
| **Copy Resume Command** | Not for VS Code Chat sessions. See [Copy and reveal](continuing-sessions.md#copy-the-resume-command-or-the-log). |
| **Copy Log Path** / **Reveal Log in File Explorer** | |

Right-click a project's header for **Open Project Folder in New Window**.

When a list, box or question from this menu, or from one of the card's own buttons, ends and nothing else opens, the keyboard focus is back on the card. SessionsAI has a key binding of its own for **Escape** in these lists and boxes, which you can see under **Escape** in VS Code's Keyboard Shortcuts. If you click somewhere else instead, the focus stays where you clicked.

### Rename a session

Rename a Claude Code or GitHub Copilot CLI session from its right-click menu or the pencil in its transcript. **Rename Session…** in the Command Palette asks you to pick one of these sessions first.

- **Claude Code:** it's the same as `/rename` inside Claude Code, so the new name shows up there and in the Claude Code extension too.
- **GitHub Copilot CLI:** the name is saved where Copilot CLI's own `/rename` saves it, so `copilot --resume <name>` finds the session by its new name. While Copilot CLI has the session open in a terminal, the rename is refused, because Copilot CLI would put its own name back. Rename it there with `/rename`, or close it and try again. If the session is open in a [Chat here](chat-here.md#chat-with-a-copilot-cli-session) tab, the rename ends that chat first and goes ahead; the tab stays open, and your next message there picks the session up again. If that chat has something [running in the background](chat-here.md#while-copilot-has-something-running-in-the-background), the rename asks first, because ending the chat stops it. While Copilot is still replying in the tab, the rename is refused: wait for the reply to finish, or stop it, and rename again. Sessions from older Copilot CLI versions, saved as a single `.jsonl` file, have no name to change.

VS Code Chat sessions can't be renamed here.

## Search

Press `/` to search. The search covers the card details and the full conversation: your prompts, Claude's replies, messages from other Claude sessions, and the paths of files Claude's tools read or edited, but not tool output. Its subagents' replies and the paths of the files they changed are searched too. When a session matches inside its conversation, its card shows the matching passage.

Press Enter in the search box to open the first result. Results in groups you collapsed during the search come last. If the results aren't in yet, it opens as soon as they are, unless you type more, press Escape or go somewhere else first.

Opening a transcript from a search highlights your search words and starts at the first match. See [Transcripts](transcripts.md#search-in-a-transcript).

Click the **?** in the search box for a list of the filters below. Click one to add it to the search.

| Type | To find |
| --- | --- |
| `auth bug` | sessions containing both words, anywhere, in any case |
| `"race condition"` | the exact phrase |
| `-flaky` or `-"some phrase"` | sessions that *don't* contain it |
| `redis OR postgres` | sessions containing either word |
| `source:copilot` or `-source:chat` | sessions from one tool, or all but one (`claude`, `copilot`, `chat`), among the sources the list shows |
| `file:auth.ts` | Claude Code and Copilot CLI sessions that changed a file whose path contains `auth.ts` (`file:src/auth` works too) |
| `skill:ship` | Claude Code and Copilot CLI sessions that used a skill whose name contains `ship`, whether Claude loaded it or, in Claude Code, you typed it as `/ship-change` (Claude Code's own bundled skills, such as `/simplify`, count only when Claude loads them). A skill that failed to load, or was refused, doesn't count |
| `has:commits`, `has:pr`, `has:edits` | Claude Code and Copilot CLI sessions that made a commit, opened a pull request or changed files; `-has:…` for the opposite |
| `vault:SA-12` | sessions connected to that [agent vault](agent-vault.md#sessions-and-items) item: the ones that worked on it, and the ones that only touched it, marked **touched**; `-vault:SA-12` for the rest. Needs an agent vault folder set |

`file:`, `has:commits` and `has:edits` count what a session's subagents changed and committed too. An edit you denied, or one that failed, doesn't count.

VS Code chats never match `file:`, `skill:` or `has:`, and always match their `-` forms.

A Copilot CLI plugin's skill is named the way you type it, `<plugin>:<skill>`, so `skill:<plugin>` finds every session that used one of that plugin's skills.

### Find the sessions that worked on a file

Right-click a file in the Explorer, or right-click its editor tab, and choose **Search Sessions for This File**. The sidebar opens with the file name in the search box. **SessionsAI: Search Sessions for This File** in the Command Palette searches for the file in the active editor.

Sessions whose subagents changed the file are found as well. So are those where it was changed in a git worktree, even one deleted since: the search goes by the file's name.

### From the Command Palette

**SessionsAI: Search Sessions…** opens the same search in a box at the top of the window, transcripts included, with the same filters, `vault:` among them. Enter opens the transcript of the session you pick, and the ▶ button on a row resumes it.

## Keyboard

| Key | Action |
| --- | --- |
| `/` | Focus search |
| Enter (in the search box) | Open the first matching session |
| Esc (in the search box) | Clear the search |
| ↑ / ↓ | Move between sessions |
| ← / → | Collapse or expand a group |
| Enter | Open transcript |
| Ctrl+Enter (Cmd+Enter on macOS) | Resume |
