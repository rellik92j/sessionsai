# SessionsAI

**Find, read and pick up any Claude Code session without leaving VS Code. Your GitHub Copilot CLI and VS Code Chat sessions show up too.**

[Claude Code](https://claude.com/claude-code) saves every conversation you have with it, but finding an old one means scrolling through `claude --resume` and guessing from the first line. SessionsAI adds a sidebar that shows all of your sessions across every project. You can search everything you and Claude said, read any conversation as a chat transcript, see what each session used and cost (or chart what all of them cost, by day, model and project), and resume it in one click, or carry it over into a fresh session, even in a different tool. Your [GitHub Copilot CLI and VS Code Chat](#github-copilot-cli-and-vs-code-chat-sessions-too) sessions are listed alongside, so one search covers all of them.

![The SessionsAI sidebar next to a transcript, with the Session details panel open](docs/images/overview.png)

## What you can do with it

### Browse every session in one place

The sidebar shows a card for each session with its title, your latest prompt, when it happened, the git branch, the agent it ran as (for a session started with `claude --agent`, also shown in its transcript and on the Overview), how many prompts it has, and badges for subagents and pull requests. A pulsing green dot marks sessions that were active in the last few minutes. A Claude Code session that is open in another Claude Code process right now, such as a terminal, gets a **Live in a terminal · idle** or **· working** tag (the wording follows where it runs). The transcript then shows a notice above the message box that says so and lists the subagents and background shells still running in it. A chat you run in the tab with **Chat here** gets the same notice (**Still running in this chat**) while work it started is still going. Each subagent or shell is one line, like Claude Code's own agent list: its name, what a subagent is doing now (hover for the whole step), how long it has been running (hover for when it started) and, for a subagent, its tokens as Claude Code counts them (`↓ 27.4k`, the size of its latest request). Click **Open run** beside a subagent in the notice to open its run, even after the place where Claude started it has scrolled far up.

Each card also shows what the session cost, plus a couple of [usage badges](#see-what-a-session-used-and-cost) when they're worth knowing about.

- **Projects** groups sessions by folder, and each project gets its own colored avatar. **Recent** groups them by date (Today, Yesterday, Previous 7 Days, and so on).
- **Workspace** filter: show only the sessions started in the folders you have open in this window.
- **Source chips** under the search box filter by tool (Claude Code, Copilot CLI, VS Code Chat). See [below](#github-copilot-cli-and-vs-code-chat-sessions-too).
- Hover a card for quick actions: resume, continue in a new session, open in Claude Code chat, read the transcript, or copy the session ID. Right-click for more.
- **Rename** a Claude Code session from its right-click menu or the pencil in its transcript. It's the same as `/rename` inside Claude Code, so the new name shows up there and in the Claude Code extension too.
- **Agent-team sessions** often all carry the agent's name (several called "Project Lead", say). When a session's name is its agent's name and it has received a message from another Claude session, its title adds what it was about, as **Project Lead — *topic***. The topic is Claude Code's own title for the session, or else its first prompt, or else the first message it received. A session with no prompt or title of its own, only a message from another session, is titled with the sender's name and that message.

The sidebar refreshes on its own as sessions change, and everything follows your VS Code color theme.

### Search everything you and Claude said

![Searching sessions, with the matching passage shown under each card](docs/images/search.png)

Press `/` to search. The search covers the card details and the full conversation: your prompts, Claude's replies, messages from other Claude sessions, and the paths of files Claude's tools read or edited, but not tool output. When a session matches inside its conversation, its card shows the matching passage.

To find the sessions that worked on a file, right-click it in the Explorer or right-click its editor tab and choose **Search Sessions for This File**. The sidebar opens with the file name in the search box.

| Type | To find |
| --- | --- |
| `auth bug` | sessions containing both words, anywhere, in any case |
| `"race condition"` | the exact phrase |
| `-flaky` or `-"some phrase"` | sessions that *don't* contain it |
| `redis OR postgres` | sessions containing either word |
| `source:copilot` or `-source:chat` | sessions from one tool, or all but one (`claude`, `copilot`, `chat`) |
| `file:auth.ts` | Claude Code sessions that changed a file whose path contains `auth.ts` (`file:src/auth` works too) |
| `skill:ship` | Claude Code sessions that loaded a skill whose name contains `ship` |
| `has:commits`, `has:pr`, `has:edits` | Claude Code sessions that made a commit, opened a pull request or changed files; `-has:…` for the opposite |

### Read a session as a chat

![A transcript with an expanded edit diff, a table and a code block](docs/images/transcript.png)

Click a session to open its transcript. Your prompts are on the right and Claude's replies are on the left, with markdown, tables and syntax-highlighted code that you can copy.

- Each tool call is a compact row with a ✓ or ✗. Click it to see the input and output. File edits show as a red/green diff.
- Hide tool calls to read just the conversation, or jump straight to the latest message.
- Images in your prompts show as thumbnails under the prompt, in the order you sent them, whether you sent them with **Chat here** or pasted them into `claude` in a terminal. Click a thumbnail to open the image full size; press Escape or click to close it. Thumbnails load as you scroll to them, so a session full of screenshots still opens quickly. An image that can't be shown (one the session log no longer has, or a type other than PNG, JPEG, GIF or WebP) shows as **[image]**. This works for Claude Code sessions; Copilot CLI and VS Code Chat sessions don't show images.
- A message you sent while Claude was still working shows where Claude read it, marked **sent mid-turn**. Its cost stays with the prompt Claude was answering.
- A message another Claude session sent to this one (from an agent team, for example) shows as a **session message** card on the left: the sender's name and initials, the time, and the message itself. It appears where Claude read it, whether it arrived between turns or while Claude was working, and one that Claude Code logged twice shows once. These messages aren't counted as prompts. On the session's sidebar card, the message count includes them (hover it to see how many came from other sessions), and search finds their text.
- Subagents show as their own green speaker with the prompt Claude gave them and their reply. One that ran in the background shows twice: where Claude started it, and where its reply reached Claude, so you can see what Claude was doing in between and what it did with the reply. Click **Open run** on a subagent, or its row under Subagents in **Session details**, to read its whole run read-only: every tool call, command and message.
- If you opened the transcript from a search, your search words are highlighted and it starts at the first match. Step through matches with F3 / Shift+F3.
- The **Session details** panel (the sidebar button at the top right) lists what the session did: files changed, commits (click for the diff), pull requests, its to-do list as it left it, skills and slash commands, subagents, MCP servers, web lookups, files read, tool calls with failures, and every prompt so you can jump between them. Each subagent's row shows how many tool calls it made and the tokens it used (counted the same way as the **Tokens** tile). While a subagent is running, its row also shows what it is doing now, such as `Bash: npm test` or `Thinking…`, and keeps up as it works; the same step appears beside it in the notice above the message box. When it finishes, the step goes and the totals stay.
- Hover a changed file to compare it with how it was before the session (the last commit before the session started, against the file now), see only the session's own edits, or find the other sessions that changed it. Click a skill to find the other sessions that used it.
- Each prompt shows what Claude's reply to it cost at API prices and how long it took, beside the prompt and in the panel's prompt list, with a bar against the costliest one.
- **An open transcript keeps up with its session.** When the session's log grows (you're talking to Claude in a terminal, say, or in another chat), new messages and results appear in the tab as they arrive, without moving your scroll position, losing a half-typed message or collapsing what you expanded. If you're at the bottom, the tab follows along. If you've scrolled up, the jump-to-latest button gets a dot and reads "New messages below" until you reach the bottom. A subagent's **Open run** tab updates the same way while that run is still writing.
- **Two processes on one session.** If two Claude Code processes write to the same session at once, its log forks into two branches. Each reply stays under the prompt it answers, and a reply that was logged after the other branch went on is marked **other branch**. When the other branch's real answer arrives, the placeholder reply ("No response requested.") that closed that turn is hidden.
- Transcripts open in a single preview tab that the next one replaces, so tabs don't pile up. Double-click a session, or click **Keep open**, to give it a tab of its own.
- **Zoom a transcript without zooming VS Code.** Hold Ctrl (Cmd on macOS) and scroll, or pinch on a trackpad, to make everything in the tab bigger or smaller, from 70% to 200%. Ctrl+0 (Cmd+0) puts it back to 100%. Every transcript tab uses the same size, and it's remembered for next time.

### See what a session used and cost

![Usage stats above a transcript: context, prompt cache, cost and tokens, with the cost breakdown expanded](docs/images/stats.png)

The top of each transcript shows the numbers Claude Code's status line shows while a session runs, so you can check them for any session, long after it ended:

| Stat | What it tells you |
| --- | --- |
| **Context** | How full the context window was at the last request. Once it's filling up, continuing in a new session gives Claude room again. |
| **Prompt cache** | Whether the conversation is still cached, with a countdown, how long ago the last request was, and whether it's a 1-hour or 5-minute cache. Resuming while it's warm reads the context at a fraction of the price. After it expires, the whole context is written to the cache again. |
| **Cost at API prices** | What the session's tokens cost at Claude API prices, subagents included. Expand **Cost breakdown** to see each token type. On a Pro or Max plan you aren't billed per token, so this shows what the session would cost through the API. |
| **Tokens** | Tokens in and out, and how much of the input was read from the cache. |

Under the stats, **Plan usage** shows how much of your plan's limits you've used, like the 5-hour limit in Claude Code's status line: the 5-hour window and the weekly one, each with a bar and when it resets. The bar is green under 50%, yellow under 80% and red from 80%. The figures belong to your account, not to one session, so every Claude Code transcript shows the same ones. They come from Claude Code while you chat in a transcript (**Chat here**) and update after each reply. Without a chat running, the transcript shows the last figures read, with how long ago that was, and a window whose reset time has passed shows as **reset** (`5h reset` in the top bar) instead of its old figure. While a Claude Code transcript is open and in view, the figures refresh by themselves once they are more than 15 minutes old, so working in a terminal doesn't leave them hours behind. Click **Check now** on the Plan usage line to read them fresh at any time: it asks Claude Code for them in a second or so, without starting a chat or touching a session.

When you scroll down into the conversation, a one-line version of the stats stays in the bar at the top, with the 5-hour figure and the switch for showing tool calls. Click it to go back to the top.

To keep the full header in view instead, click the pin button in the top bar, next to the Session details button. The title, chips, stats tiles and Plan usage then stay under the top bar while the conversation scrolls beneath them, and a prompt you jump to from Session details lands just below them. Click the pin again to let the header scroll away. Pinning applies to every transcript tab and is remembered for next time.

#### Keep the prompt cache warm

If you'll come back to a Claude Code session later, you can keep its prompt cache from expiring in the meantime, so resuming reads the conversation from the cache instead of paying to write all of it again. Click the **Prompt cache** tile, or the cache countdown in the bar at the top, while the cache is still warm, and pick **Keep warm for 30 min**, **1 hour**, **4 hours** or **until I stop**. Each choice shows about how many refreshes it takes and what they cost, next to what a cold resume would cost. You can also find **Keep prompt cache warm…** at the end of the ⌄ menu next to **Continue in new session**.

You don't need the transcript open for it:

- **In the sidebar**, right-click a Claude Code session and choose **Keep Prompt Cache Warm…**. While it's kept warm, its cache badge turns orange and reads "kept warm", and the right-click menu has **Stop Keeping Warm**.
- **From the Command Palette**, **SessionsAI: Keep Session's Prompt Cache Warm…** lists your Claude Code sessions whose cache is still warm, most recent first.
- **In the status bar**, while anything is kept warm, an item shows how many sessions are kept warm and what their refreshes have cost so far, for example "2 kept warm, $0.06". Click it to see each session with its end time and spend, then pick one to stop it, or **Stop all**. **SessionsAI: Stop Keeping Sessions Warm** in the Command Palette opens the same list.

The menu opens with your usual duration already selected, so pressing Enter starts it. That's 1 hour unless you change `claudeSessions.keepWarm.defaultDuration`.

Just before the cache would expire, SessionsAI sends the session one short message in the background, which reads the cached conversation and so restarts the cache's timer. On a 1-hour cache that's one refresh every 50 minutes, each costing a small fraction of a cold resume. It adds nothing to the session's log or the transcript. A refresh is skipped while the session is busy somewhere else (a reply in its transcript, or a terminal), since that work keeps the cache warm by itself.

While a session is kept warm, the tile says until when and how much this run has spent, and the countdown starts again from each refresh. Click **Stop** on the tile, or pick **Stop keeping warm** from the same menu, to stop it. It also stops by itself when the time you picked is up, when the next refresh would go past the spend cap (`claudeSessions.keepWarm.spendCapUsd`, $1.00 by default), when the cache expired anyway (for example while the computer was asleep), and when you close the VS Code window. The tile says why it stopped. The spend cap counts each run on its own: starting again, or picking a new duration, starts again from $0. After your next turn in a kept-warm session, the tile says whether that turn read its context from the cache.

It's offered only for Claude Code sessions whose cache is still warm: a refresh can't bring back a cache that has already expired. If two VS Code windows keep the same session warm, only one of them refreshes it each time.

![Session cards with cost, context and prompt cache badges, under the source chips](docs/images/cards.png)

Cards keep it short. Each one shows the cost, plus two badges that only appear when they're worth acting on:

- **Context**, once the window is more than half full. It turns yellow from 80%.
- **Prompt cache countdown**, while the cache is still warm. It turns orange and says "kept warm" while the cache is kept warm.

The numbers are worked out on your machine from the token counts in the session logs, using Claude API list prices. They leave out the few small background requests Claude Code doesn't log, such as naming the session.

### See all your sessions at a glance

![The overview: totals, cost per day split by model, projects, models and recent sessions](docs/images/overview-page.png)

Click the dashboard button at the top of the sidebar, or run **SessionsAI: Open Overview**, to open a summary in an editor tab. For the current week (from Monday) or month, the last 7, 30 or 90 days, or all time, it shows:

- **Totals:** cost at API prices, sessions, prompts, projects and active days.
- **Cost per day:** each bar is split by model or by project, whichever you pick under **Color by** (or **Total** for plain bars), with a legend below. Hover a bar for that day's breakdown. A model or project keeps its color when you change the range.
- **Projects and Models:** each one's sessions, prompts, cost and share.
- **Sessions:** the most recently active, or switch to the most expensive. Click one to read its transcript.

The overview starts with the projects in your current workspace. Use the **Projects** menu to switch to **All projects** or tick the ones you want, or click a project's name in the table to show just that one. The page remembers your range, projects and color choice.

Cost is counted on the day each request was made, so a session that ran over several days is split across them.

### Pick up where you left off

![Continue in New Session with Tool or Model: choosing Claude Code, GitHub Copilot CLI or VS Code Chat for the new session](docs/images/continue.png)

You'll find these on each card and at the top of each transcript. This is how they work for Claude Code sessions; [Copilot CLI and VS Code Chat sessions](#github-copilot-cli-and-vs-code-chat-sessions-too) work much the same way.

- **Resume** (▶) opens `claude --resume <id>` in a terminal tab beside your editor, in the session's project folder. If the session is already open, its terminal is focused instead. If it is live in another Claude Code process, a second process on it would fork its log, so Resume, **Open in Claude Code Chat**, **Chat here** and sending to the CLI first show a warning that names what is still running there. Choose the button that ends in **Anyway** (for example **Resume Anyway**) to go ahead, or Cancel to do nothing. Continue in New Session doesn't ask, because it starts a separate session.
- **Continue in New Session** (⮕) starts a fresh session with a handoff of where the old one stopped. The handoff includes your last request, Claude's last reply, the files it edited and read, any open to-dos, the current `git status`, and the path to the old transcript. If you asked the old session to write a handoff (for example "save a handoff.md for this session", or a handoff skill), the new prompt opens with where it was saved, including any copies, and tells Claude to read it first. Claude is asked to summarize and wait for your instruction before changing anything. Use this when a session has grown too long to keep working in.
- **Continue in New Session with Tool or Model…** does the same, but first asks where the new session runs: the Claude Code CLI, Claude Code Chat (the Claude Code extension's chat tab, offered when that extension is installed), GitHub Copilot CLI or VS Code Chat. For a CLI it then asks which model and effort level to use, instead of that CLI's settings. The two chats open with the handoff in the input box, so you can pick a model there and press Enter. This also lets you move work between tools, for example from a Copilot chat to Claude Code. Find it in a card's right-click menu, or click the ⌄ next to **Continue in new session** in a transcript.
- **Pick an agent:** a new Claude Code CLI session (from **Continue in New Session with Tool or Model…** or **Send with a model and effort…**) also asks which agent to start as: none, one from the session folder's `.claude/agents/` or your `~/.claude/agents/`, or any name you type. It is passed as `claude --agent <name>`. Resuming doesn't ask, because Claude Code ignores `--agent` with `--resume`.
- **New Claude Code Session…** (+ at the top of the sidebar, or the command palette) starts a blank session: pick the folder (a workspace folder, or any folder), then the model, effort and agent, and `claude` opens in a terminal there with those as `--model`, `--effort` and `--agent`. To start one in a SessionsAI tab instead, use **New Session, Chat Here** (see [Chat here](#chat-here-claude-code-sessions)).
- **Open in Claude Code Chat** reopens the session in the chat panel of the official Claude Code extension, if you have it installed.
- **Copy Resume Command** copies the line that resumes the session in a terminal of your own, such as `cd "<folder>" && claude --resume <id>` (or the Copilot CLI one). **Copy Log Path** copies the full path of the session's log file, and **Reveal Log in File Explorer** shows that file in your system's file manager. All three are in a card's right-click menu and in the ⌄ next to **Continue in new session** in a transcript. VS Code Chat sessions have no resume command, so they offer only the two log entries.

#### Reply from the transcript

![The message box at the bottom of a transcript, with its menu open: send to this session or a new one, in Claude Code, Copilot CLI or VS Code Chat](docs/images/reply.png)

At the bottom of every transcript there's a message box. Type what you want next and press Enter (Shift+Enter adds a line). The line under the box always says what will happen:

- Normally your message goes to **this session**: it resumes in the Claude Code CLI (or Copilot CLI) with your message sent straight away.
- When resuming isn't a good idea, it starts **a new session with a handoff** instead, and the handoff ends with your message rather than asking Claude to wait. That happens when the session's prompt cache has expired and its context holds 100k tokens or more, because resuming then pays to cache the whole conversation again while a handoff starts small, or when its context is 80% full or more. While the cache is still warm, or the conversation is smaller, resuming is the cheaper way on, so that's the default. VS Code Chat can't take a message into an existing chat, so a VS Code Chat session always gets a handoff.
- The ⌃ next to **Send** changes both: this session or a new one, and which tool (Claude Code CLI, Claude Code chat, GitHub Copilot CLI or VS Code Chat). **Send with a model and effort…** asks for those first, for the CLIs. The tool you pick is remembered for that kind of session.

The CLIs and VS Code Chat send your message at once. The Claude Code chat can only put it in its input box, so press Enter there. Once it's sent, the transcript tab closes, as it does after **Resume** (see `claudeSessions.closeTranscriptOnResume`). If the session is already running in one of SessionsAI's terminals, that terminal comes forward and your message is copied to the clipboard to paste there. An unsent message stays in the box when you reload the transcript.

#### Chat here (Claude Code sessions)

For a Claude Code session the message box starts on **Chat here**: you talk to the session in its transcript tab, which stays open. Claude Code runs in the background (`claude -p --resume`, no terminal), your message shows at once, and the reply streams in below the transcript until the session log records it. Further messages go to the same Claude Code process; one typed while Claude is working is queued and sent when the turn ends. Each queued message has two buttons next to its **queued** pill: **Edit** takes it out of the queue and puts it back in the message box, with its images, so you can change it and send it again, and **Remove** drops it. Either way the running turn carries on and the other queued messages keep their places. Unlike Claude Code in the terminal, where a message typed mid-turn reaches Claude once the running tool calls finish, a queued message here waits for the whole turn to end, so you can still change it. If you'd rather Claude see it sooner, press **Send now** (the paper-plane button) on that message while Claude is working. It goes to Claude Code at once. If a tool call is running, Claude reads the message when that tool finishes, inside the same turn, and one reply answers both. If Claude is only writing text, the message runs as its own turn as soon as the reply ends, ahead of the other queued messages. A sent message shows **sent, reaches Claude after the running tool** and has no Edit or Remove any more, because Claude Code can't give it back. **Stop** doesn't bring it back either: the running turn stops and the sent message runs next. Once Claude has read it, the transcript shows it once, marked **sent mid-turn** when it joined the running turn. Send now is for Claude Code sessions only. **Stop** interrupts the running turn without ending the chat, and **End chat** closes the Claude Code process, as closing the tab does. If Claude is still replying when you end the chat or close the tab, the reply is not cut off: it finishes and is saved to the session, and then the process exits (messages still queued come back to the message box instead of being sent). Until then the tab shows the reply finishing, and **Stop** still interrupts it. A message you send meanwhile isn't lost or refused: it shows below the transcript with a **waits for the previous reply to finish** pill, the Send button reads **Queue**, and once the reply is saved and the old process has exited, the message starts a new chat. If that new chat can't start (the session is open in a terminal now, say), the message returns to the box. **Resume**, **Open in Claude Code Chat** or sending to the CLI also put waiting messages back in the box, so they don't take the session straight back. Closing the tab sends nothing. Closing the window gives a running reply a moment to finish, then interrupts it.

The bar above the box picks the permission mode: **Ask me** (the default), Accept edits, Plan, Auto, or **Decline prompts**. To start every chat in another mode, for example Auto, set `claudeSessions.chatPermissionMode`. If Claude Code does not take a mode (Auto where your Claude Code version or account does not offer it, say), the chat tells you and the picker shows the mode Claude Code runs in. In every mode but Decline prompts, a tool call that needs approval shows a card in the tab naming the tool and what it would do (the command, or the file with a preview of its content or diff), with **Allow** and **Deny**. Allow lets it run this once; Deny declines it and Claude carries on without it. To tell Claude why, or what to do instead, press **Deny with note…**, type in the box that opens and press Enter (or the box's **Deny**): Claude gets your note with the denial and can change course. Escape or **Cancel** closes the box without answering. When Claude Code offers a standing permission for the request, the card also has **Allow for this session**. It lets the call run and grants what the card lists (for example every call of a tool, or access to a folder) for as long as this chat runs, so you aren't asked again. The grant ends when you close the tab, press **End chat** or change the permission mode, and nothing is written to your settings files. When Claude Code offers to remember a rule for the project (for a command such as `git tag`, say), the card also has **Always allow in settings.local.json** and shows the exact rule it would save, such as `Bash(git tag *)`. It lets the call run and has Claude Code save the rule to the project's `.claude/settings.local.json`, so neither this chat, later chats in that folder, nor Claude Code in the terminal asks for it again. To take it back, remove the rule from that file. The file is meant for you alone and is normally kept out of git; if your project does not ignore it, it shows up in `git status`, so add `.claude/settings.local.json` to your `.gitignore` before you commit. When Claude asks for several at once, the cards are answered in order. In Plan mode the plan itself comes as a card, with **Approve plan** and **Keep planning**, and **Keep planning with note…** to tell Claude what to change in the plan. When Claude asks you questions before it goes on (its AskUserQuestion tool, common when planning), they come as a card too, in every mode but Decline prompts: each question with its choices, check boxes where more than one may be picked, and **Other** with a box for your own answer. **Send answers** sends them once every question has one, and Claude carries on with them; **Skip** answers nothing and Claude carries on without. A card still open is denied if you press **Stop**, end the chat or close the tab, and closed if Claude Code exits, so a turn never waits on a card nobody can answer. Decline prompts declines everything that needs approval without asking, with a note in the tab. Changing between Ask me and Decline prompts takes effect at once; changing to any other mode restarts Claude Code between turns. Chat here needs the `claude` executable itself (`claude.exe` on Windows, from the PATH or `~/.local/bin`, or `claudeSessions.claudeCommand` set to its path); an npm `.cmd` shim is not run. Two Claude Code processes on one session fork its log, so Chat here refuses while the session is open in one of SessionsAI's terminals and asks first when something else wrote its log in the last few seconds, and **Resume** (or sending to the CLI, or **Open in Claude Code Chat**) asks to end the chat first. While Claude is still replying in the chat, it offers to **wait for the reply** (a notification shows the wait, which you can cancel; the session opens once the reply is in) or to **stop it now**.

**Model.** Next to the permission mode, the bar shows the model the chat runs on: the session's own model until you pick another, and once a chat runs, the one Claude Code reports (hover it for the full model name). Pick **Opus**, **Sonnet**, **Haiku** or **Fable** (each the latest of its family) to switch. The change applies from your next message, without restarting Claude Code; picked while Claude is replying, it takes effect once that reply is done. Every chat the tab starts afterwards, after **End chat** say, runs on the model you picked too. If Claude Code can't switch (your account doesn't offer that model, for example), the chat says so and stays on the model it had. The pick belongs to the tab: it doesn't change your Claude Code settings, and keeping a session's cache warm still uses the session's own model.

**Notifications.** You don't have to watch the tab while Claude works. When a reply finishes, or a permission, plan or question card is waiting for your answer, and the chat's transcript tab isn't the active tab of a focused VS Code window (you switched to another file or tab, or to another app), a notification says so and names the session. Its **Show** button brings the tab back, or reopens the transcript if you closed the tab meanwhile. Each reply and each card is notified once, nothing is notified while you're looking at the tab, and a turn you stopped yourself isn't notified. A GitHub Copilot CLI chat notifies when its reply finishes, too. To turn this off, set `claudeSessions.chatNotifications` to `false`.

**Images.** Paste a screenshot or other image into the message box (Ctrl+V, or Cmd+V on macOS), or drag an image file onto the box while holding **Shift** (without Shift, VS Code opens a dropped file in the editor instead). Each image shows as a thumbnail above the box, with an **×** to remove it, and goes to Claude with your next message; you can also send images with no text. The box takes PNG, JPEG, GIF and WebP images, up to 10 MB each, 8 per message, and 25 MB for all of a message's images together. Anything else is not added, and a line above the box says why. Images go with **Chat here** only: pick it in the ⌄ menu to send them. Your message's bubble says how many images went with it, and once the session log has the message the transcript shows them as thumbnails under it. If a message is taken back unsent (with **Stop**, say), its images return to the box with its text. Unsent text survives a reload of the window, but unsent images do not, so paste them again after a reload.

**Quote in reply.** Select text anywhere in the conversation, or in a reply that is still streaming in, and a **Quote in reply** button shows under it. It puts the passage in the message box as a quote (each line starting with `> `) where your cursor was, with an empty line after it for your answer. Nothing is sent until you press Enter. It works the same in a GitHub Copilot CLI chat. Transcripts with no Chat here, such as VS Code Chat sessions, don't offer it.

**Remote Control** in the bar lets you carry on the chat from claude.ai or the Claude app. Press it, or type `/rc` or `/remote-control` in the message box, and Claude Code gives a link for the session. A line under the bar then says that Remote Control is on, shows the link with **Copy link**, and has **Turn off**. You don't need to send a message first: if no chat is running, Remote Control starts one. Anyone who has the link can send messages in this chat and answer its permission requests, so share it only with yourself and turn it off when you're done. A permission request answered on the other side closes its card in the tab, marked **Answered through Remote Control**. Remote Control needs a chat running in the tab: while a message is still waiting for an ended chat to stop, or while the session is open in a terminal, `/rc` stays in the message box and the tab says why. When it is a terminal that has the session, that note has a **Show Terminal** button that takes you to it. Type `/rc` while an ended chat is still finishing its reply and the line under the bar says Remote Control is turning on; it comes on once that chat has stopped, and you can type your next message meanwhile. Turn it off with the button, **Turn off**, or `/rc off`. It also goes off when you press **End chat** or close the tab, or when Claude Code exits. If Claude Code refuses to turn it on (for example because your organization does not allow it), the tab shows the reason. Changing to a permission mode that restarts Claude Code turns it on again in the new process.

**Start a new session here.** **New Session, Chat Here (Claude Code)** (the speech-bubble button at the top of the sidebar, next to +, or the command palette) opens a tab for a brand-new Claude Code session, so you don't have to start it in a terminal first. It starts in your workspace folder; with several folders open you pick one, and with none you choose a folder. If the folder's `.claude/agents/` or your `~/.claude/agents/` has agents, you then pick which one the session starts as (passed as `claude --agent <name>`), or **Default** for none; the tab shows the agent you picked, and the session keeps it for every later message. With no agents there is no such step. The tab is empty, with the message box on Chat here and the permission picker set as for any chat: whatever mode you pick before the first message is the mode Claude Code starts in. The model picker shows **Default** (whatever your Claude Code settings say) until you pick a model, and a model picked before the first message is the one the session starts on. Nothing runs until you send that first message, so closing the tab before then leaves no process and no session behind. The first message starts Claude Code in the background as Chat here does for an existing session, and once Claude Code has started the session the tab becomes its transcript, named after your first prompt, and the session shows in the sidebar by itself. Until then the tab has no Resume, Continue or Remote Control, since there is no session yet to act on; they appear once it has started. This is for Claude Code only; **New Claude Code Session…** (+) still starts one in a terminal, with a model, effort and agent of your choice, and also lets you type the name of an agent it doesn't find.

**Claude's to-do list.** When Claude keeps a to-do list while it works (its TodoWrite or task tools), the list shows in a panel just above the chat bar, so it stays in view at the bottom of the tab while the conversation scrolls. Its top line says how many items are done and what Claude is on now, and each item shows whether it is done, in progress or not started. The list changes as Claude updates it, during the reply. Click the top line to fold the list away to that one line, and again to bring it back; it stays folded in that tab. The panel hides when there is no list, and once every item is done and the reply is over. Recent Claude Code versions only offer these tools for some models and accounts, so many chats never show a list.

**Hooks.** When one of your Claude Code hooks runs during a chat and blocks something (a `PreToolUse` hook that refuses a command, say), a small line in the reply names the hook and gives its reason, for example "PreToolUse:Bash hook blocked this: …". The blocked tool call shows as declined, not failed, both while the reply runs and in the transcript once it is in the session log. The transcript does the same for sessions run in a terminal: a call a `PreToolUse` hook refused shows as declined, and the Session details panel does not count it as a failure. A hook that fails without blocking gets a line with its exit code and error. A hook that runs fine and prints something gets a quieter line, and one that prints nothing shows nothing. Lines for blocked and failed hooks stay until your next message, so you can still see why something stopped after Claude has replied. Hook lines need Claude Code 2.1.89 or later; with an older Claude Code the chat works as before, just without them.

**`/clear`** isn't sent from Chat here. In Claude Code it starts a new session, and the tab would go on showing this one, so `/clear` (and its other names, `/reset` and `/new`) stays in the message box and the tab says why. To start afresh, use **Continue in new session**, from the button on that note or the top bar.

**Slash commands and skills.** Type `/` at the start of an empty message box to see what can follow it: first the commands Chat here handles itself (`/rc`, `/clear` and their other names), then the slash commands and skills Claude Code lists for this folder, your project's own included, each marked as a skill or a command. Each row shows Claude Code's short description of the command and what it takes after its name, such as `<name>`; hover a row for the full description and the command's other names. Keep typing to narrow the list. Typing one of a command's other names, such as `/review` for `/code-review`, finds it too. Use the arrow keys and Enter or Tab, or click, to put a command in the box, ready for anything you want to add after it; nothing is sent until you send it. Escape closes the list. A command, or one of its other names, that you have typed out in full goes with one Enter, as before. With an older Claude Code that does not report descriptions, the list shows names only. Claude Code reports its list when a chat sends a message, so until a chat has run in a folder the list has only Chat here's own commands; after that it is remembered for the folder, also in new windows. Commands Claude Code marks as terminal commands are marked "terminal": some still work here, and the others say so in the reply. Copilot CLI sessions have no list.

#### Chat here (GitHub Copilot CLI sessions)

A GitHub Copilot CLI session's message box starts on **Chat here** as well. Copilot CLI has no long-lived chat mode, so each message runs one `copilot --resume=<id> --output-format json` process in the session's folder, with your message on its standard input (so quotes, line breaks, `%`, `$` and backticks arrive as typed, whatever their length). Every message continues the same session and its log. The reply streams into the tab; one message typed while Copilot is working is queued for the next turn. **Edit** and **Remove** on a queued message work as they do for Claude Code. **Stop** ends the running turn's process. Between turns no process holds the session, so Resume works without ending anything. Images can't be sent to a Copilot CLI session from here: pasting or dropping one shows a note in the box, and only Claude Code sessions take them. `/clear` is sent like any other message: Copilot CLI doesn't run it as a command here, so it goes to the model, which may clear its own context and carry on in the same session (sometimes by redoing your last request). The tab stays on that session either way.

Copilot CLI cannot ask for approval in this mode, so the bar picks what it may do up front: **Read only** (the default: reading and searching files in the session's folder, nothing else), **Allow edits** (`--allow-tool=write`: file edits too, still no shell commands) or **Allow all tools** (`--allow-all-tools`: shell commands too; paths stay limited to the session's folder). A tool call the mode does not allow is declined, with a note in the tab naming the mode that would let it run. A change applies from the next message. Chat here runs `copilot` (`copilot.exe` on Windows) from the PATH, or `claudeSessions.copilotCommand`; an npm `.cmd` shim is run through cmd.exe, which is safe here because the message is not on its command line. The same guards as for Claude Code apply: Chat here refuses while the session is open in one of SessionsAI's terminals, and asks first when something else wrote its log in the last few seconds.

### GitHub Copilot CLI and VS Code Chat sessions too

The sidebar also lists your [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli) sessions and your VS Code Chat (GitHub Copilot Chat) conversations, next to your Claude Code sessions. Each card has a badge naming its tool. You can search all of them and read any of them as a transcript.

- **Source chips** under the search box: **All**, then one chip per tool with its session count. Click a chip to show only that tool's sessions, then click others to add them. Click a chosen chip to remove it, and removing the last one goes back to **All**. The chips appear once more than one tool has sessions. They change the current window only. The `claudeSessions.sources` setting chooses what a new window starts with.
- **Resume** runs `copilot --resume <id>` for a Copilot CLI session. For a VS Code chat, the button reads **Open in Chat**. It opens the conversation in this window if the chat belongs to this window's folder. If it doesn't, you can open that folder in a new window, because VS Code shows a chat only in the window of its own folder.
- **Continue in New Session** works for these sessions too. A Copilot CLI session continues in a new Copilot CLI session. A VS Code chat continues in a new chat in agent mode, with the handoff in the input box so you can pick a model and press Enter.
- Open in Claude Code Chat, and the usage and cost figures, are for Claude Code sessions only. Copilot logs record no token usage, so the overview labels its cost **Claude only** when other tools are shown. The overview has its own source chips.

Sessions are read from `~/.copilot/session-state` (or `$COPILOT_HOME`), and from the `workspaceStorage` folders of VS Code and VS Code Insiders. Chats from remote, WSL or SSH windows, and from other editors built on VS Code, are not included.

## Install

You need **VS Code 1.90 or newer**. To use Resume and Continue in New Session, you also need the **[Claude Code CLI](https://docs.claude.com/en/docs/claude-code/setup)** installed, so that `claude` runs in a terminal.

The other tools are optional. Their sessions are listed whenever their logs are on your machine, but to resume or continue them you need:

- **[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli)**, so that `copilot` runs in a terminal, for Copilot CLI sessions.
- The **GitHub Copilot Chat** extension, for opening VS Code chats and continuing work in a new chat.

The **[Claude Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code)** extension is optional too. With it installed, **Open in Claude Code Chat** reopens a Claude Code session in the extension's chat tab, and **Continue in New Session with Tool or Model…** can continue any session in a new Claude Code chat tab instead of a terminal.

To install it:

1. In VS Code, open the Extensions view, search for **SessionsAI**, and click **Install**. Or install it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=rellik92j.sessionsai), or from a terminal:

   ```sh
   code --install-extension rellik92j.sessionsai
   ```

2. Click the **SessionsAI** icon in the Activity Bar.

VS Code keeps it up to date on its own.

If you installed an earlier version from a `.vsix` file, uninstall that one first. It was published as `local.claude-sessions`, so VS Code treats it as a different extension and won't update it.

Each release's `.vsix` is also on the [Releases page](https://github.com/rellik92j/sessionsai/releases/latest), for installing with **Install from VSIX…** in the Extensions view's `…` menu.

## Privacy

SessionsAI only reads the session logs that are already on your machine: Claude Code's in `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects` if you set it), GitHub Copilot CLI's in `~/.copilot/session-state`, and VS Code Chat's in VS Code's `workspaceStorage` folder. It sends nothing over the network and never deletes your logs. The one thing it writes is a rename: renaming a Claude Code session appends one line to that session's log, exactly as Claude Code's `/rename` does.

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

The **SessionsAI: Search Sessions…** command in the Command Palette searches transcripts too, **SessionsAI: Search Sessions for This File** searches for the file in the active editor, and **SessionsAI: Open Overview** opens the overview. With a transcript in front, **SessionsAI: Zoom In Transcript**, **Zoom Out Transcript** and **Reset Transcript Zoom** change its size from the keyboard; you can give them shortcuts of your own in Keyboard Shortcuts.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSessions.sources` | all three | Tools whose sessions a new window shows: `claude`, `copilot-cli`, `vscode-chat`. |
| `claudeSessions.projectsDir` | `""` | Folder with Claude Code's session logs. Empty means `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`. |
| `claudeSessions.copilotDir` | `""` | GitHub Copilot CLI's folder. Empty means `$COPILOT_HOME` or `~/.copilot`. |
| `claudeSessions.vscodeUserDir` | `""` | VS Code's user data folder, for chats. Empty means the default folders of VS Code and VS Code Insiders. |
| `claudeSessions.groupBy` | `project` | Group sessions by `project` or `date`. |
| `claudeSessions.currentWorkspaceOnly` | `false` | Only show sessions from the open workspace folders. |
| `claudeSessions.hideEmptySessions` | `true` | Hide sessions with no prompts or replies. |
| `claudeSessions.claudeCommand` | `claude` | Command used to launch Claude Code when resuming or continuing. |
| `claudeSessions.copilotCommand` | `copilot` | Command used to launch GitHub Copilot CLI, both when resuming or continuing in a terminal and for Chat here. |
| `claudeSessions.terminalLocation` | `editor` | Open CLI terminals as an `editor` tab or in the bottom `panel`. |
| `claudeSessions.chatPermissionMode` | `ask` | The permission mode Chat here starts a Claude Code chat in: `ask` (Ask me), `acceptEdits`, `plan`, `auto` or `deny` (Decline prompts). It applies to chats started after you change it; the picker still changes the mode of a running chat. |
| `claudeSessions.chatNotifications` | `true` | Notify when a Chat here reply finishes or a permission, plan or question card is waiting, while its transcript tab isn't the active tab of a focused window. The notification's **Show** button brings the tab back. |
| `claudeSessions.keepWarm.spendCapUsd` | `1` | The most, in US dollars at Claude API prices, that one run of **Keep prompt cache warm** may spend on refreshes for a session. Each start counts from $0, and each window counts its own refreshes. |
| `claudeSessions.keepWarm.defaultDuration` | `1h` | The duration that's already selected when the **Keep prompt cache warm** menu opens, so Enter starts it: `30m`, `1h`, `4h` or `untilStopped`. |
| `claudeSessions.showThinking` | `false` | Show Claude's thinking blocks in transcripts. |
| `claudeSessions.transcriptLineWidth` | `full` | How wide transcript text gets: `full` (the whole column), `comfortable` (about 95 characters) or `narrow` (about 75). Code and tool output always use the full column. |
| `claudeSessions.pinTranscriptHeader` | `false` | Keep a transcript's header (title, chips, stats and plan usage) in view while you scroll. The pin button in a transcript's top bar turns it on and off. |
| `claudeSessions.transcriptZoom` | `100` | How big everything in a transcript tab is drawn, in percent, from 70 to 200. Ctrl+scroll in a transcript changes it. |
| `claudeSessions.reuseTranscriptTab` | `true` | Reuse one preview tab for transcripts. When off, every transcript gets its own tab. |
| `claudeSessions.closeTranscriptOnResume` | `true` | Close a transcript tab when you resume, continue or open its session from it. |

## Development

```sh
npm install
npm test          # compile, bundle and run unit tests (plus a smoke test against your real ~/.claude/projects)
npm run test:e2e  # drive the chat in a real VS Code window (local only; see docs/dev/e2e.md)
npm run package   # build releases/sessionsai-<version>.vsix
```

Press F5 with this folder open to run the extension in a development host.

How the code is laid out:

| Path | What it does |
| --- | --- |
| `src/extension.ts` | Activation, commands, file watching, resuming and continuing sessions |
| `src/sessionStore.ts` | Find and load the session logs of every tool (cached by file size and time) |
| `src/sessionParser.ts`, `src/copilotCliParser.ts`, `src/vscodeChatParser.ts` | Parse Claude Code, GitHub Copilot CLI and VS Code Chat logs |
| `src/sources.ts`, `src/transcripts.ts` | What differs between the tools, and picking the right parser for a transcript |
| `src/usage.ts` | Tokens, API-priced cost (also by day and model), context fill and prompt-cache state |
| `src/prices.json`, `scripts/sync-prices.mjs` | Claude API prices per model; the script refreshes them from LiteLLM's price map, and a weekly workflow opens a pull request when they change |
| `src/model.ts`, `src/query.ts` | Loaded sessions, grouping and filters, and the search syntax |
| `src/sidebarView.ts`, `media/sidebar.*` | The sidebar webview |
| `src/transcriptPanel.ts`, `src/markdown.ts`, `media/transcript.*` | Transcript tabs |
| `src/transcriptUpdate.ts` | Which blocks of an open transcript changed when its log grew, so the tab updates in place |
| `src/claudeChat.ts`, `src/chatView.ts` | Chat here: the long-lived `claude -p --resume` process and its permission requests, and what the tab shows below the transcript (the streaming reply, permission cards, waiting messages, hook notices, and the to-do panel above the chat bar) |
| `src/copilotChat.ts` | Chat here for Copilot CLI sessions: one `copilot --resume=<id> --output-format json` process per message, its JSON output, and the tool allowances each mode grants |
| `src/insights.ts` | What a session did, for the transcript's Session details panel |
| `src/subagentProgress.ts` | A subagent's tokens, tool calls and current step, read incrementally from its own log for the Session details rows and the live notice |
| `src/usageLimits.ts` | The plan's 5-hour and weekly usage limits, from Claude Code's `rate_limit_event` and `get_usage` reply |
| `src/overview.ts`, `src/overviewPanel.ts`, `media/overview.*` | The overview tab: `overview.ts` builds the numbers, the panel picks the projects |
| `src/handoff.ts` | The prompt that starts Continue in New Session |
| `src/agents.ts` | The Claude Code agents a new session can start as, and the `claude` arguments that launch it |
| `src/keepWarm.ts`, `src/keepWarmView.ts` | Keep prompt cache warm: the refresh schedule, spend cap and cross-window claims, and what the transcript's cache tile, the menu and the status bar show |

Files without VS Code imports (the three parsers, `usage`, `query`, `overview`, `handoff`, `agents`, `insights`, `subagentProgress`, `keepWarm`, `keepWarmView`, `markdown`, `format`) are unit tested directly from `out/`; `test/activation.test.js` loads the bundled extension against a fake VS Code API and drives the webviews' messages.

`npm run test:e2e` goes one step further: it starts a real VS Code with the extension, opens transcripts, chats with a stand-in `claude` (so it never calls a model) and clicks Send, Stop, End chat, Allow and Deny. It is local and opt-in (a window opens while it runs, and the first run downloads VS Code), it is not part of `npm test`, and it does not run in CI. See [`docs/dev/e2e.md`](docs/dev/e2e.md).

`docs/dev/` holds the findings behind Chat here: [`claude-stream-json.md`](docs/dev/claude-stream-json.md) (how Claude Code's stream-json mode behaves for a resumed chat), [`copilot-chat.md`](docs/dev/copilot-chat.md) (Copilot CLI's JSON output, stdin prompts and tool allowances) and [`keep-alive.md`](docs/dev/keep-alive.md) (keeping a session's prompt cache warm). The `scripts/trial-*.mjs` drivers behind them, and `prepare-keep-warm-check.mjs`, `keep-session-warm.mjs` and `show-session-cache.mjs` for the manual cache checks in `keep-alive.md`, are developer scripts, not part of the extension: they are not bundled, tested or packaged, and the trial drivers and `keep-session-warm.mjs` call the real `claude` CLI.

Every pull request to `main`, and every push to it, runs `npm test` on Windows in GitHub Actions (`.github/workflows/test.yml`), then checks the file list `vsce` would package and builds a throwaway `.vsix` to validate the manifest.

The file-list check is `scripts/check-package.mjs`, and it also runs on every local `vsce package` or `npm run package` (through `vscode:prepublish`). Packaging stops if a required file is missing (the bundle, the codicon font and stylesheet, or any file in `media/` that git tracks), or if sources, tests, source maps, `.claude/`, `.tmp/` or any other gitignored local-only file would ship. CI's clean checkout never has those local-only folders, so there it only catches a `.vscodeignore` rule going missing. Files actually sitting in them are caught only by the local run, on the machine where releases are packaged.

## License

[MIT](LICENSE)
