# Transcripts

Click a session in the sidebar to open its transcript. Your prompts are on the right and Claude's replies are on the left, with markdown, tables and syntax-highlighted code that you can copy.

![A transcript with an edit expanded to its diff, and Claude's reply below it with a table](../images/transcript.png)

## Reading a session

- Each tool call is a compact row with a ✓ or ✗. Click it to see the input and output.
- A Claude Code tool call you denied shows as **Declined**, not failed, whether you denied it on a [permission card](chat-here.md#permission-cards) in Chat here or at Claude Code's prompt in a terminal. If you gave a reason (**Deny with note…**, or typing what to do instead in the terminal), it shows under the row as "You said: …". The Session details panel does not count a declined call as a failure. A GitHub Copilot CLI call you denied on a card in Chat here shows as **Declined** too, with your note.
- A file edit opens to a line diff, in the colours of VS Code's diff editor: removed lines, added lines and the unchanged lines around them, with the words that changed within a line marked. The label counts the lines removed and added.
  - For a Claude Code session, the diff is the one Claude Code logged, with the file's line numbers before and after in the margin, and `⋯` between parts of the file far apart. Edits from older versions of Claude Code, and GitHub Copilot CLI edits, show the same kind of diff worked out from the replaced and replacement text, without line numbers.
  - A Claude Code Write that created a file shows its content, every line added. One that replaced a whole file shows how the file changed.
  - A long diff stops after 200 lines (fewer when the lines are long) and says how many more there are.
  - **Open diff**, at the right of the Change label, opens that one edit in VS Code's own diff editor, beside the transcript. Its title names the file and which of the session's edits of it this is, such as "app.ts, edit 3 of 7". When Claude Code logged the file as it was before the edit, the diff is the whole file just before the edit against the whole file just after it. Claude Code leaves that out for files over 10,000 characters, and older versions and other tools never log it. For those edits the diff is the replaced text against the replacement alone, and its title ends with "changed text only". The next **Open diff**, or **Show this session's edits** (below), takes the place of this one, in the same editor group, unless you have kept its tab open (by double-clicking the tab, say).
  - Both sides of that diff come from the session's log, so it opens without git, and for a file that has since moved, been deleted, or was never in a repository. They are read-only, keep the file's syntax highlighting, and close without asking to save. The diff is always a text diff, even for a file type you have set to open in another editor, such as Markdown files in the preview, and shows inline or side by side as your **Diff Editor: Render Side By Side** setting says.
- If you changed a Claude Code edit or new file before allowing it (with [Edit, then allow](chat-here.md#see-and-change-a-file-edit-before-you-allow-it), or in the Claude Code extension's own diff), its row shows what was actually written, not what Claude proposed. The row is marked **edited by you**, and opened it says "You changed Claude's proposal before allowing it. This is what ran." The session's own edits of that file, from [Session details](#session-details), show what ran too, and when they open as a list of edits, the same note.
- Hide tool calls to read just the conversation, or jump straight to the latest message.
- Each prompt shows what Claude's reply to it cost at API prices and how long it took, beside the prompt and in the Session details prompt list, with a bar against the costliest one. A Copilot CLI prompt shows its [estimated cost](usage-and-cost.md#copilot-cli-sessions) the same way.
- Claude's thinking blocks are hidden unless you turn on `claudeSessions.showThinking`.
- `claudeSessions.transcriptLineWidth` sets how wide text gets: `full` (the whole column), `comfortable` (about 95 characters) or `narrow` (about 75). Code and tool output always use the full column.

### Images

Images in your prompts show as thumbnails under the prompt, in the order you sent them, whether you sent them with [Chat here](chat-here.md#images) or pasted them into `claude` in a terminal. Click a thumbnail to open the image full size; press Escape or click to close it. Thumbnails load as you scroll to them, so a session full of screenshots still opens quickly.

An image that can't be shown (one the session log no longer has, or a type other than PNG, JPEG, GIF or WebP) shows as **[image]**. This works for Claude Code and Copilot CLI sessions; VS Code Chat sessions don't show images.

Images attached to a Copilot CLI prompt show the same way. Copilot CLI usually keeps a copy of the image in the session log, and that copy is shown. When the log has no copy (older Copilot CLI versions, or an image Copilot CLI left out), the image file the prompt attached is shown instead, if it is still where it was. If it has been moved or deleted, or is on a network share, the prompt shows **[image]**.

### Messages sent mid-turn

A message you sent while Claude was still working shows where Claude read it, marked **sent mid-turn**. Its cost stays with the prompt Claude was answering.

### Messages from other sessions

A message another Claude session sent to this one (from an agent team, for example) shows as a **session message** card on the left: the sender's name and initials, the time, and the message itself. It appears where Claude read it, whether it arrived between turns or while Claude was working, and one that Claude Code logged twice shows once.

These messages aren't counted as prompts. On the session's sidebar card, the message count includes them (hover it to see how many came from other sessions), and search finds their text.

In a GitHub Copilot CLI session, a message another agent sent into the conversation shows the same way, marked **agent message**, with the agent's name when it's one of the session's own subagents and "Another agent" otherwise. It isn't counted as a prompt either, and the sidebar card's count calls it a message from other agents. A subagent's own task is not one of these: it shows on the subagent's card.

### Subagents

Subagents show as their own green speaker with the prompt Claude gave them and their reply. One that ran in the background shows twice: where Claude started it, and where its reply reached Claude, so you can see what Claude was doing in between and what it did with the reply.

While a subagent that Claude waits on is still working, its card says **Running** with what it is doing now, such as `Running · Bash: npm test`, and the tool call that started it shows a spinner. Spinners and other animations in transcripts and the sidebar follow VS Code's **Reduce Motion** setting (`workbench.reduceMotion`): with motion reduced they stand still and a spinner shows a filled circle instead, and with it set to `off` they move even when your system asks for reduced motion. The reply takes its place when it arrives. **No reply recorded.** means the subagent stopped without one, for example because the Claude Code process that ran it has exited.

The card of a subagent that Claude started in the background says how that subagent stands:

- **running**: it is still working. Its row in **Session details** shows what it is doing now.
- **waiting**: it has nothing to do until something it started in the background itself, such as a build, has ended.
- **unfinished**, with **Didn't finish, so there is no reply.**: the Claude Code process that ran it ended first. What it had written until then is in its run, which **Open run** shows. Its row in **Session details** has an **Unfinished** tag.
- **stopped**, with **Stopped before it replied.**: you or Claude stopped it.
- No label: it has finished, and its reply is on the card.
- **background**: its reply shows where it reached Claude, or it isn't known yet whether it is still working.

If a subagent whose reply is on its card is sent another message, the card says **running** until it has answered. A subagent that an API error ended shows **The subagent failed:** and the error in place of a reply.

A line such as **3 background agents hadn't finished when Claude Code was started again** means that Claude Code was closed, or ended by itself, before agents it had started in the background had finished. They were still working, or you had stopped them just before. The line shows where you went on with the session, with the agents' names under it. Click a name to open that agent's run and see how far it got. An agent stops with the Claude Code process that ran it. If that process is still open, for example in a terminal, its agents go on there and report there. A fork's transcript has the line too when the session you forked had such agents.

Beside its name, a subagent's card shows the model and effort it runs at in a small label, such as `Opus · med`, or `Haiku` alone for a model with no effort setting. The label gives the model family without its version; a model it does not know by family shows its short name instead. Hover over it for the full model name and effort level; a screen reader reads them too. They are the ones its latest request actually ran at, as its own log records them, not the ones Claude asked for. If they changed during the run, the tooltip also lists the earlier ones. Nothing is shown until the subagent has made its first request, or when its log does not record a model, for example in older sessions.

In a narrow editor, for example a split, a card's **Stop** and **Open run** show only their icons; hover one to see what it does. A long subagent name is shortened with an ellipsis, and if the line still does not fit, the rest moves whole onto a second line.

Click **Open run** on a subagent, or its row under Subagents in **Session details**, to read its whole run: every tool call, command and message. A run's top bar has **Back to session**, **Reload**, a button to copy the agent ID and one to open the subagent's raw log. Its header shows the same model and effort label as its card, after the agent type, with the same tooltip, and follows along if the model or effort changes while the run is still going.

A run's tab has a message box of its own. While the session runs in [Chat here](chat-here.md#messaging-a-background-agent-while-it-works) and an agent it started in the background is still working, you can send that agent a message from there; the main session passes it on. Otherwise the box is disabled and says why.

While the session runs in Chat here, a running subagent also has a **Stop** button: on its card, on its row in **Session details**, on its line in the notice above the message box, and beside **Send** in its own run's tab. It stops that subagent only, and Claude carries on without it (see [Stopping one subagent](chat-here.md#stopping-one-subagent)). A subagent that was stopped shows a **stopped** label on its card, with **Stopped before it replied.** in place of a reply, and a **Stopped** tag on its row in Session details.

#### Copilot CLI subagents

A [GitHub Copilot CLI](copilot-and-vscode-chat.md) session's subagents show the same way: a card where Copilot started each one, with the prompt it was given, its reply, and the model and effort it ran at, and a row under Subagents in **Session details** with its type, tool calls and tokens. A subagent Copilot started in the background shows its reply on that card once it has finished. One that failed says why in place of a reply. **Open run** opens its whole run in a tab of its own. Its raw-log button opens the session's log, since Copilot CLI keeps a subagent's run in the session's log rather than a file of its own.

While Copilot CLI has the session open, a subagent still at work says **Running** with what it is doing now, as above. A Copilot CLI subagent can't be stopped on its own or sent a message from here: its card has no **Stop**, and its run's message box and **Stop** are turned off and say why. Stopping the main session's turn stops it too.

### Two processes on one session

If two Claude Code processes write to the same session at once, its log forks into two branches. Each reply stays under the prompt it answers, and a reply that was logged after the other branch went on is marked **other branch**. When the other branch's real answer arrives, the placeholder reply ("No response requested.") that closed that turn is hidden.

If a Claude Code conversation was rewound (with `/rewind` in a terminal, or by resuming it at an earlier message), the turns after that point are no longer part of the conversation: Claude does not see them, and neither does the transcript. They are left out, and one line, such as "Rewound: 2 later prompts left out of the conversation", marks where they were. A prompt taken back before its reply arrived is left out the same way. The sidebar leaves them out too: they don't count in the session's prompts, aren't shown as its last prompt, and a search doesn't find the session by their text. A session rewound to its very first prompt keeps that prompt as its title. A handoff (**Continue in New Session**) quotes only prompts and replies still in the conversation, though it still lists files those turns changed, since the changes may still be on disk. What those turns cost still counts in the session's usage and cost.

To go on from an earlier message without losing what came after it, use [Fork from here](chat-here.md#fork-from-an-earlier-message) on that message.

## Search in a transcript

If you opened the transcript from a [search](sidebar-and-search.md#search), your search words are highlighted and it starts at the first match. Step through matches with F3 / Shift+F3, and press Esc to clear them. Messages that arrive while the transcript is open are highlighted and counted too.

## Session details

The **Session details** panel (the sidebar button at the top right) lists what the session did:

- files changed;
- commits (click one to see its changes);
- [what its subagents changed and committed](#what-the-subagents-changed), in a closed **By subagents** group;
- every pull request it opened, its subagents' included (click one to open it on GitHub);
- sessions [forked](sidebar-and-search.md#forked-sessions) from this one (click one to open its transcript);
- its to-do list as it left it;
- skills and slash commands (a skill counts once it loaded, so one that failed to load or was refused isn't listed; a Copilot CLI plugin's skill is named `<plugin>:<skill>`, as in the `skill:` filter);
- subagents;
- MCP servers whose tools it called (one that was only connected isn't listed);
- web lookups;
- files read;
- tool calls, with failures;
- every prompt, so you can jump between them.

In a wide editor the panel sits beside the conversation, and the conversation's scrollbar runs down the panel's left edge while the panel's own is at the right. In a narrow one the panel opens over the conversation instead. Either way, the mouse wheel over the panel scrolls the panel only, and stops at its end rather than moving on to the conversation.

Beside the conversation, the panel can be made wider so that long file paths and subagent descriptions fit. Drag its left edge, which lights up when you point at it. Or press Tab until the edge is selected, then use the Left and Right arrow keys (with Shift for bigger steps), or Home and End for the narrowest and widest. Double-click the edge, or press Enter on it, to put it back to its default width. The width you choose is the same in every transcript tab and is remembered (`claudeSessions.transcriptDetailsWidth`). The panel is never narrower than its default, and never wider than half the editor or than leaves the conversation room for a full line. In a narrower editor it gets narrower, and it goes back to the width you chose when there is room again. When the panel opens over the conversation, it is always the default width.

Each subagent's row shows its description with the same model and effort label beside it (see [Subagents](#subagents)), and under them its type, how many tool calls it made and the tokens it used (counted the same way as the **Tokens** tile). While a subagent is running, its row also shows what it is doing now, such as `Bash: npm test` or `Thinking…`, and keeps up as it works; the same step appears beside it in the [notice above the message box](#sessions-that-are-still-running). When it finishes, the step goes and the totals stay.

Subagents are listed in the order they started. Each list in Session details shows its first eight rows, with **Show N more** for the rest. While any subagent is running, the Subagents list splits in two: **Running** at the top lists every running subagent, however many, and **Done** lists the rest below it, still in the order they started. So a running subagent is never behind **Show N more**, even in a long session. When it finishes, it moves back to its place under **Done**. While the pointer or keyboard focus is in the list, rows stay where they are, so nothing moves while you go to click one. They move once you leave the list.

The To-dos list works the same way. To-dos are listed in the order Claude wrote them, and while one is in progress the list splits in two: **In progress** at the top, and **Others** below it with the rest, done or not started, in their order. So the to-do Claude is on now is never behind **Show N more**, however long the list. Rows stay where they are while the pointer or keyboard focus is in the list, and move once you leave it.

A GitHub Copilot CLI session's to-dos come from the small database Copilot CLI keeps in the session's folder, which SessionsAI only reads. They can also be **Blocked**, which shows with its own icon and is listed under **Others**. This needs a recent VS Code; see [The to-do list](chat-here.md#the-to-do-list).

Hover a changed file for three actions:

- **Compare with before the session** compares the file at the last commit before the session started with the file as it is now. It needs the file to be in a git repository, and anything changed since the session (by you, or by a later session) shows as well. Without a repository it shows the session's edits instead.
- **Show this session's edits** shows only what the session did, from its log: the file just before the session first changed it against the file as the session's last change left it. A file the session created has an empty left side. Like **Open diff** on an edit, it opens beside the transcript and needs neither git nor the file on disk. If the file was changed from outside the session between two of its edits, the tab's title says so, because those changes are on the right side too.
- **Find sessions that changed** the file searches the sidebar for them.

Both diffs open in VS Code's text diff editor, even for a file type you have set to open in another editor, such as Markdown files in the preview, and show inline or side by side as your **Diff Editor: Render Side By Side** setting says.

Some logs do not record the file as it was before the session's edits: those from older versions of Claude Code, edits to files of 10,000 characters or more, and GitHub Copilot CLI sessions. For those, **Show this session's edits** opens a read-only document listing each edit's replaced and replacement text instead, with a line at the top saying why. It closes without asking to save.

To look over everything at once, click **Review all changes** in the **Files changed** heading. It opens VS Code's multi-file changes editor, titled with the session's name, with one diff per changed file: the same diff **Show this session's edits** opens for that file, so a file the session created is shown as new. Files whose log does not record them before the session's edits are left out, and a message names them once the editor opens. The button shows when the log records at least one changed file before the session's edits. Markdown files show as text diffs here too.

Click a commit to open its changes in VS Code's multi-file changes editor, titled with the commit's short hash and subject. Each file the commit touched has its own diff, the file before the commit against the file in it: a new file has an empty left side, a deleted one an empty right side, and a renamed file is listed under its new name. A merge commit is compared with its first parent. Markdown files show as text diffs here too. To read the commit's message and see how many lines each file changed, hover the commit and click **Show commit message and stat**. It opens read-only, so its tab closes without asking to save.

Click a skill to find the other sessions that used it.

### What the subagents changed

**Files changed** and **Commits** list what the main session did itself. What its subagents did, and any subagents those started, is in a group of its own below them, **By subagents**. It starts closed, with the number of files and commits beside its name, and isn't there when the subagents changed and committed nothing.

Each file and each commit is listed once, however many subagents changed it. A subagent often works in a git worktree, a copy of the project under `.claude/worktrees/`, and a file changed in several of them is still one row, shown by its place in the project. Click it to open the file where a subagent last changed it. If that worktree is gone, the project's own copy opens, and a message says so when the file is in neither. Hover it to **find sessions that changed** the file. Commits work as the main session's do.

While the session runs, the group is brought up to date each time the main session goes on, such as when a subagent finishes.

A GitHub Copilot CLI session has no such group yet. To see what one of its subagents changed, open that subagent's run: its own Session details lists it.

## The top bar

Besides **Resume**, **Continue in new session** and its ⌄ menu (see [Continuing sessions](continuing-sessions.md), and [Fork a session](chat-here.md#fork-a-session) for its **Fork Session**), and **Open in chat** for a Claude Code session when the Claude Code extension is installed, the top bar has:

- the pencil, to [rename](sidebar-and-search.md#rename-a-session) a Claude Code or Copilot CLI session;
- **Reload**;
- a button to copy the session ID;
- a button to open the raw session log;
- the pin, to [keep the header in view](usage-and-cost.md#keep-the-header-in-view);
- the **Session details** button.

Once you scroll into the conversation, the bar also shows a [one-line version of the stats](usage-and-cost.md#the-compact-bar). For a Claude Code session it starts with the model and effort, then the permission mode the session last ran in, named as the [Chat here](chat-here.md) mode picker names it (for example **Auto** or **Accept edits**). A mode the picker doesn't offer, such as `bypassPermissions`, shows under Claude Code's own name for it. While a chat runs in the tab, it shows that chat's mode instead; hover it to see which of the two it is. Nothing shows when the log records no mode, as in older sessions.

## An open transcript keeps up with its session

When the session's log grows (you're talking to Claude in a terminal, say, or in another chat), new messages and results appear in the tab as they arrive, without moving your scroll position, losing a half-typed message or collapsing what you expanded. If you're at the bottom, the tab follows along, and it stays at the bottom when you resize the window or open VS Code's bottom panel. If you've scrolled up, the jump-to-latest button gets a dot and reads "New messages below" until you reach the bottom. That happens when a new message arrives, and when the last reply gets more text or another tool call. A tool's result, or a change to an earlier message, doesn't add the dot.

A subagent's **Open run** tab updates the same way while that run is still writing.

### Sessions that are still running

A Claude Code session that is open in another Claude Code process right now, such as a terminal, is tagged **Live in a terminal · idle** or **· working** on its sidebar card (the wording follows where it runs). Its transcript then shows a notice above the message box that says so and lists the subagents and background shells still running in it.

A chat you run in the tab with **Chat here** gets the same notice (**Still running in this chat**) while work it started is still going.

Each subagent or shell is one line, like Claude Code's own agent list:

- its name;
- for a subagent, what it is doing now (hover for the whole step);
- for a subagent, the model and effort it is running at, such as `Opus · med` (see [Subagents](#subagents));
- how long it has been running (hover for when it started);
- for a subagent, its tokens as Claude Code counts them (`↓ 27.4k`, the size of its latest request).

If you resume a subagent from its transcript view in Claude Code, even one that had already finished, it is back on the list while it runs again, and its time counts from when you resumed it. The same goes for one Claude resumes by sending it a message.

Click **Open run** beside a subagent in the notice to open its run, even after the place where Claude started it has scrolled far up.

In a chat you run with **Chat here**, a background shell's line ends with a **Stop** button that stops that shell only (see [Stopping a background shell](chat-here.md#stopping-a-background-shell)). A shell running in another process, such as a terminal, has no Stop.

## Tabs

Transcripts open in a single preview tab that the next one replaces, so tabs don't pile up. Double-click a session, click **Keep open**, or choose **Open Transcript in New Tab** from its right-click menu to give it a tab of its own. To give every transcript its own tab, turn off `claudeSessions.reuseTranscriptTab`.

When you resume, continue or open a session in Claude Code chat from its transcript, the tab closes so the session takes its place. To keep it open, turn off `claudeSessions.closeTranscriptOnResume`.

## Zoom a transcript without zooming VS Code

Hold Ctrl (Cmd on macOS) and scroll, or pinch on a trackpad, to make everything in the tab bigger or smaller, from 70% to 200%. Ctrl+0 (Cmd+0) puts it back to 100%. Every transcript tab uses the same size, and it's remembered for next time (`claudeSessions.transcriptZoom`).

With a transcript in front, **SessionsAI: Zoom In Transcript**, **Zoom Out Transcript** and **Reset Transcript Zoom** in the Command Palette change its size from the keyboard. You can give them shortcuts of your own in Keyboard Shortcuts.
