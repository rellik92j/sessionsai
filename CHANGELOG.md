# Changelog

All notable changes to SessionsAI (published as Claude Sessions before 0.4.0) are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).
Numbers in parentheses are the pull requests that made each change. Each version heading links to its GitHub release, which has the release notes and the `.vsix` for installing that version with **Install from VSIX…**.

## [0.6.106](https://github.com/rellik92j/sessionsai/releases/tag/v0.6.106) - 2026-12-30 (preview)

You can now fork a Claude Code session into a new tab, and **Session details** and search count what a session's subagents changed. If **New Session (Chat Here)** opens an empty tab for you, or you let Claude write large files in Chat here, update to this version.

### Added
- **Fork a Claude Code session.** **Fork Session**, in a card's right-click menu and in the ⌄ next to **Continue in new session**, opens a new tab with the conversation so far, marked **Not started**. Your first message there starts the fork as a session of its own, and the original stays as it was. While Claude is replying in the original, the turn it is on is left out, and the tab says so. (#642)
- **See where a fork came from.** The card and the transcript of a forked Claude Code session say **Forked from** and the original's title, and a click opens the original. The original's **Session details** lists its forks. Forks made by an older Claude Code, such as 2.1.296, have no label. (#626, #641)
- **What a session's subagents changed.** **Session details** has a **By subagents** group with the files they changed and the commits they made. It is for Claude Code sessions, and it starts closed. (#651)
- **Text you haven't sent or saved in a vault item's panel is kept** when you close the tab or reload the window, and is there when you open the item again. It is kept on this computer, not in the vault. (#657)

### Changed
- **Search counts what subagents did.** `file:`, `has:edits`, `has:commits` and **Search Sessions for This File** also find a Claude Code session by the files its subagents changed and the commits they made. (#646)
- **An edit that you denied, or that failed, no longer counts as a changed file** in `file:`, `has:edits` and handoffs. (#664)
- **A message for VS Code Chat waits in the chat's box when the session's folder isn't open in the window.** It was sent at once, so the agent worked in the wrong folder. A notice says what to do, and your text also stays in the transcript's box. Handoffs now name the folder the session ran in. (#618)
- **The permission button decides in every Copilot CLI chat**, also for a session that runs with Allow All or Assisted permissions in the terminal. The terminal keeps its own setting. What you had Copilot CLI remember there still counts in every mode. (#655)
- **Chat here follows Copilot CLI's own sandbox setting.** When the sandbox is on in your Copilot CLI settings, the chat runs in it with the same rules. The agent vault's server can't start in there; the guide says what to set. (#655)
- **Copilot CLI installed with npm on Windows starts directly**, not through its `copilot.cmd` script, so a chat gets the agent vault server also when its config path has an `&`. In other scripts, such as pnpm's or Volta's, a command Copilot runs in cmd.exe now needs `.\` before the name of a script in the current folder. (#627)
- **Transcripts draw faster**, most of all long ones with short messages. (#630)
- **Sessions with large subagent logs load and update much faster.** They could hold up every extension for seconds while the session worked. (#631)

### Fixed
- **New Session (Chat Here) no longer opens an empty tab** when your PATH has a folder that your Windows account isn't allowed to read, such as one in another user's home folder. That folder is now passed over, and `claude` or `copilot` is looked for in the next one. (#627)
- **Files that Claude writes in Chat here are saved exactly as asked.** In a large file, an accented letter, a Japanese character or an emoji could turn into `�` when you pressed **Allow**. The same could happen in a reply. (#650)
- **A chat starts in the permission mode its session was last in.** A tab with no chat yet could keep an older one, such as accepting edits when the session had since gone to Plan. (#647)
- **Your message comes back to the box when Claude Code can't resume the session**, for example because its log was deleted while the tab was open. It was lost. (#652)
- **A handoff quotes your real last request**, also when you typed it while Claude was working. (#619)
- **A handoff names the right files.** One from a VS Code Chat session in a folder with a space in its path listed none, and files changed on GitHub through a connector counted as changed on your computer. (#659)
- **Copilot CLI sessions list every changed file** in **Session details** and handoffs, also when a GPT model changed it. A handoff also has the session's open to-dos and the skills it loaded. (#635)
- **Copilot CLI sessions list the MCP servers they used** in **Session details** and handoffs. (#667)
- **Session details lists every pull request of a session**, also those its subagents opened. (#644)
- **A forked session shows the runs of the subagents it took over**, with **Open run**, and no longer shows the original's agent vault items as its own. (#658)
- **The Overview and API spend count a request once** when a forked session's log repeats it, so your totals can be a little lower than before. (#620)
- **The Overview keeps the projects you picked** when you switch between tools with the source chips. (#640)
- **Plan usage is checked with the login that Chat here uses.** With an `apiKeyHelper`, an API key or a cloud provider in your Claude Code settings, the line went back and forth between **API spend** and an empty **Plan usage**. An `apiKeyHelper` now runs at each check and has up to 5 seconds to finish. (#660, #666)
- **Last month's spend shows as reset** once a new month starts, for a Claude plan that is billed by usage. (#660)
- **Search covers all of a long Copilot CLI or VS Code Chat session.** Only the first 200,000 characters were searched. (#621)
- **Enter in the search box opens the first result of the words in the box.** It could open a result of the search before. (#639, #654)
- **Search words are marked in new messages too** while a transcript you opened from a search is growing. (#639)
- **The Sessions list no longer gets in your way when it updates.** A click in that moment did nothing, a group's header lost the keyboard, and groups you closed during a search opened again. The green dot of an active session now also goes out on time. (#654)
- **Focus Session Search works before the Sessions view has been opened once.** (#654)
- **A comment, summary or description that is being saved in a vault item's panel no longer comes back as unsent** when you switch to another tab and return. A comment was easily added twice that way. (#653, #665)
- **A HANDOFF's "Next step" and the lines after it start at the left edge** in a transcript's **Session details** too. (#625)
- **A worker always works in its own repo**, also when VS Code was started with Git variables such as `GIT_DIR` set. (#663)

## [0.6.105](https://github.com/rellik92j/sessionsai/releases/tag/v0.6.105) - 2026-12-29 (preview)

GitHub Copilot CLI sessions can use skills and custom agents in Chat here, and you can pick an agent for one that starts in a terminal. The first time you chat in a folder that Copilot CLI doesn't already trust, the tab asks whether you trust it. The agent vault has a new look in the side bar, its editor tab and an item's panel.

### Added
- **Skills and custom agents in Copilot CLI's Chat here tabs.** Your own load in every folder. What a repository brings, its skills, custom agents, hooks and MCP servers, loads only in a folder you trust. If Copilot CLI already trusts the folder, nothing asks. Otherwise your first message there opens a question with **Don't Trust**, **Trust for This Session** and **Trust and Remember**, and is sent once you answer. **Trust and Remember** also adds the folder to the ones Copilot CLI trusts. In a folder you don't trust, the `/` menu leaves out the project's skills, and Copilot has no `lsp` tool and loads nothing from your plugins. (#613, #616)
- **Pick an agent for a Copilot CLI session in a terminal.** **Continue in New Session with Tool or Model…** and **Send with a model and effort…** ask which agent to start as, as they do for Claude Code. The list has your personal agents and the project's, from `.github/agents` and `.claude/agents`, and says which were written for Claude Code. When you send to a session that is already there, **Keep the session's agent** comes first. (#604)
- **A timeline of an item's comments.** Each comment in an item's panel opens with who wrote it and what it is, such as "reviewer asked for changes", with a mark for each role and a divider for each day. Long comments fold, comments in a row by one author are joined, and buttons above them show one role at a time. (#600, #603)

### Changed
- **An item's panel names its fields and frames its sections**, so you can see where one part ends and the next begins. What you can change always shows a pencil or a button. (#596)
- **The Agent Vault view in the side bar shows each item on two lines**, so more of its summary can be read, under shaded headings. **Page Up** and **Page Down** move the keyboard a page. (#602)
- **The vault's tab has a box for each parent or status**, with a heading that stays in view while you scroll. Items without a parent are in a **No parent** box. (#599)
- **Cards are in framed columns and name the item they are under**, also when a filter hides that item. If the parent's file can't be read, the card says so. (#601, #605)
- **Questions about something that can't be undone start on the safe answer**, such as **Don't Rewind**, **Keep It Running**, **Keep Chatting** or **Don't Start**. A Space or Enter you were still typing could rewind a conversation, stop a subagent or start a worker. (#590)
- **A worker follows what your own or your organization's settings rule out for a repo**, such as sandbox settings your organization has locked. The message that the worker started names what was left out and why. (#597)
- **Chat here stops and tells you when Claude Code refuses a worker's settings**, since the repo's `ask` and `deny` rules and hooks don't apply then. The tab and a warning name the key to take out. If you send the message again, it runs without them. (#588)
- **Copilot CLI's file approvals in a WSL folder opened from Windows go by upper and lower case**, as WSL does: `proj` and `Proj` are two folders. (#591)
- **Commits don't open for a session whose folder is itself a bare Git repository**, and a commit made there with `git commit -q` shows without its hash in **Session details**. Worktrees of a bare repository work as before. (#615)
- **A commit's message no longer shows signature lines** if you have turned on Git's `log.showSignature`. (#615)
- **A full stop before a closing bracket is no longer part of a link**, as in `(see https://example.com/a.)`. (#589)

### Fixed
- **A follow-up goes out as it was when you pressed Enter.** If you pressed Enter while the message before it was still being taken, what was in the box a moment later went out instead, even half typed. It now shows as **queued** at once, with **Edit** and **Remove**. (#617)
- **Stop works while Claude Code is still starting.** Pressed in the first seconds of a chat, it did nothing, and the reply ran to its end. The line now says **Stopping…** until the turn has stopped. (#610)
- **A message Claude Code never began comes back to the message box** when you end the chat, or its process ends, before Claude Code gets to it. It could be lost. (#598)
- **An item's panel stays on the line you are reading** when its width changes, and when you come back to its tab, also with a long description open in the formatted editor. (#603, #608, #614)
- **A HANDOFF's "Next step" and the lines after it start at the left edge** in an item's panel, where they were drawn inside the last bullet above them. (#607)
- **The keyboard stays on a row's Start a Worker button** in the Agent Vault view when the vault changes, and **Tab** no longer moves to a row hidden under a heading. (#606)
- **A click on a vault row no longer lands on its tooltip** in a low side bar. (#602)
- **Two vaults with an item of the same key no longer get in each other's way.** An edit in one could be refused, or a moved card put back, because of an edit in the other. (#592)
- **SessionsAI asks less often whether a folder is your personal vault.** After **Not Now**, a change to any agent vault setting asked again. Now only another folder, or turning `giveToSessions` off and on, does. If the question can't be shown, sessions still start. (#593)
- **You can see which filter chips and buttons are on** in high contrast themes. (#611)
- **Text with an unfinished link definition no longer takes seconds to show** in a transcript or an item. (#589)

## [0.6.104](https://github.com/rellik92j/sessionsai/releases/tag/v0.6.104) - 2026-12-28 (preview)

GitHub Copilot CLI can now ask you before it edits a file or runs a command in Chat here, and a vault item's description can be edited as formatted text. If you use **Start a Worker**, update to this version: some of a repo's `deny` and `ask` rules did nothing in a worker's worktree.

### Added
- **Approval cards for Copilot CLI in Chat here.** In the new **Ask me** mode, Copilot reads files in the session's folder without asking. For anything else, such as a file edit, a shell command or a web address, a card shows what it wants to do, with **Allow**, **Deny** and **Deny with note…**, and where they apply **Allow for this session** and **View diff**. The cards have been tested with a stand-in for Copilot CLI, not yet with the real one in a VS Code window. (#560)
- **Edit an item's description as formatted text.** **Edit** in the Description section of an item's panel opens an editor with buttons for bold, headings, lists, links and more, and the usual keys. The **Markdown** button goes over to the text itself and back, and your choice is remembered. The file stays plain Markdown, and only the lines you change are changed in it. A description the formatted editor would change or can't show, such as one with a table or a nested list, opens as Markdown and says why. (#573, #575)

### Changed
- **Copilot CLI tabs in Chat here start in Ask me**, where they used to start in **Read only**, which declines everything else without asking. The other modes are still in the permission button's list. If Copilot CLI has to run one process per message, it can't ask, so the chat goes to **Read only** and says so. (#560)
- **Allow edits and Allow all tools check every file a Copilot CLI edit names**, not only the first. An edit that also touches a file outside the session's folder, or names one in a way SessionsAI can't read, is now declined. (#560, #579)
- **The questions before a newer vault value is replaced start on the safe answer**: **Keep Draft**, **Keep Text** or **Leave It**. A Space or Enter you were still typing could choose **Overwrite**. (#583)
- **The question before a vault with no `PROTOCOL.md` is given to sessions starts on Not Now**, which gives nothing and asks again at the next start. A stray key could choose **Use It**, which is remembered. (#584)
- **An item's History says more.** It names the first label added to a list and the last one removed, says what changed in a long file, and gives the reason when the history can't be read. (#572)

### Fixed
- **A repo's `Read(/…)` and `Edit(/…)` rules apply in a worker's worktree.** A `deny` rule such as `Read(/secrets/**)` blocked nothing there, and an `ask` rule never asked. They still don't apply in a worktree on a network path. (#574)
- **One wrong value in a repo's settings file no longer costs a worker its rules and hooks.** A value of the wrong type in one file took away the `ask` and `deny` rules and hooks of both, or kept the worker from starting. Now the worker keeps them, gets nothing else from that file, as in the repo itself, and the message that it started names the file and the key. (#571, #581)
- **What one of a repo's settings files turns off stays off for a worker**, such as `enableArtifact: false`, whatever the other file says. If both set `maxEffortLevel`, the lower one counts. (#578)
- **A worker starts only on the item you clicked.** If the vault folder changed after the item was shown, a worker could start on another vault's item with the same key. Now nothing starts, and a message says so. (#585)
- **One session no longer runs in two places** when you start it twice at nearly the same time, such as **Resume** with **Wait for the Reply** and then a message in the tab. The two could write to the same log. (#570)
- **A message typed in the preview tab goes to its own session**, even if you open another session before it is sent. (#570)
- **A vault field that an agent changes again while SessionsAI asks about it** is asked about again. Your answer used to replace the second change without telling you. (#586)
- **Text you type while a summary or description is being saved is kept.** The editor stays open and says that the last part isn't saved yet. Saving a text you didn't change no longer writes anything. (#575)
- **Links in an item's panel open once**, and only `http`, `https` and `mailto` links open. They opened twice, and VS Code opened other kinds too. The same rule now holds for links in the HANDOFF in a transcript's **Session details**. (#577, #580)
- **Copilot CLI edits in a folder on a network share or in WSL**, opened from Windows, are matched to their files, so **Allow edits** no longer declines one that is inside the folder. (#579)
- **A session whose id starts with a dash isn't started.** Claude Code or Copilot CLI would read the id as an option. It needs a log or folder that something else made or renamed; its transcript still opens. (#582)
- **A long path in the chat's red error box wraps**, where it was cut off and made the page scroll sideways. (#576)

## [0.6.103](https://github.com/rellik92j/sessionsai/releases/tag/v0.6.103) - 2026-12-25 (preview)

If you use **Start a Worker**, update to this version: a repo's settings files could give a worker more than they can give a session in the repo itself, such as skipping permission prompts. SessionsAI can also add agents to a repo now, and you can put the cards in the vault's tab in your own order.

### Added
- **Add agents that work from the vault to a repo.** **SessionsAI: Add Agents to a Repo…**, in the Command Palette and the Agent Vault view's **…** menu once a vault folder is set, writes three Claude Code agents into a repo's `.claude/agents/`: `orchestrator`, `worker` and `reviewer`. It lists the files before it writes them and never writes over one that is there. (#553)
- **Rules that ask before a merge, release or publish.** After the agents are added, SessionsAI offers to add rules to the repo's `.claude/settings.json` that make Claude Code ask before commands such as `gh pr merge` and `npm publish`. **Add Rules** adds them; **Not Now** leaves the file alone. A command written another way can get past them, and the guide lists how. (#558)
- **Rank the cards in a column** of the vault's tab, by dragging a card up or down or with **Alt+Up** and **Alt+Down**. The order is the one the vault app's board shows. Agents don't pick work by it. Dragging has been tested with a simulated mouse on Windows only. (#554)

### Changed
- **A worker whose agent isn't committed no longer starts**, when the repo has other agents in Git. It could run without the agent you picked. The message names the file to commit. (#550)
- **The `PROTOCOL.md` of a new agent vault** no longer has rules that could stop an agent from resuming its own item. A vault you already have keeps its file. (#549)

### Fixed
- **A repo's settings files no longer give a worker more than Claude Code takes from a repo.** Since 0.6.101, a worker in a worktree of its own got the repo's `.claude/settings.json` and `settings.local.json` as if they were your own settings. So a repo could start a worker in the `bypassPermissions` mode, which skips permission prompts, or have its allow rules apply before you trusted the repo. Now these are left out, and the message that the worker started names what you would notice is missing. `ask` and `deny` rules and hooks still apply. If you relied on such a setting, the guide says where to put it instead. (#559)
- **A repo's settings no longer turn on fast mode for a worker**, which costs more. (#563)
- **A worker's session keeps its repo's settings when you continue it.** Once the worker's first tab or terminal was closed, the session went on without the repo's uncommitted `ask` and `deny` rules and hooks. Settings files that start with a byte order mark are now read too. (#564)
- **A one-word message to the Claude Code CLI**, such as `update` or `stop`, reaches Claude. It used to run Claude Code's own command of that name. If `claude` is a script you wrote yourself, such a word now goes in a file that the session is told to read, and some scripts can't pass that on. The guide says which, and what to set instead. (#552)
- **A transcript at its end stays there** when you resize the window or open VS Code's bottom panel, and when Claude's last reply grows. New messages could stop being followed. (#555, #562)
- **The jump button says "New messages below" when the last reply grows** while you are scrolled up, not only when a new message arrives. (#565)
- **The keyboard returns to the session's card** after a list or question opened from the card's own buttons or with Ctrl+Enter. (#566)
- **Session cards can be read in a very short sidebar.** The project's header now scrolls away with them, where it used to cover them. (#556)

## [0.6.102](https://github.com/rellik92j/sessionsai/releases/tag/v0.6.102) - 2026-12-24 (preview)

The agent vault gets an editor tab of its own, and SessionsAI can now create a vault for you. Claude's questions in Chat here come one at a time, and there are many fixes to Chat here and to messages sent to a terminal.

### Added
- **Create an agent vault from SessionsAI.** **SessionsAI: Create Agent Vault…**, in the Command Palette and in the Agent Vault view while no folder is set, asks for a folder, a first project and its key, and makes the vault with a `PROTOCOL.md`: the rules agents follow in it. Nothing is made before you click **Create**. (#527)
- **The whole vault in an editor tab.** The table icon in the Agent Vault view's title, or **SessionsAI: Open Agent Vault in an Editor Tab**, opens every item as a list you can sort by any column and group by status or parent. **Cards** shows the items in a column per status, as a board. (#489, #501)
- **Filters and due dates in the vault's tab.** Filter by type and reporter as well as by text and project, and use **Hide later** to leave out items that start after today. Overdue items are marked. (#516)
- **Drag a card to another column** to change its item's status. Columns the vault's workflow doesn't allow are dimmed. If an agent changed the item's status meanwhile, its change is kept and a warning says so. This is new: it has been tested with a simulated mouse on Windows only. (#512, #517)
- **Change an item from its row or card.** Right-click it, in the Agent Vault view or the vault's tab, for **Change Status…**, **Change Priority…**, **Assign…** and **Labels…**. **Shift+F10** opens the same menu from the keyboard. (#508, #520, #524)
- **Search every vault item by words.** **SessionsAI: Open Agent Vault Item…** now lists the items and narrows them as you type words from a key or summary. It used to take only an exact key. (#513)
- **An item's history.** **History**, at the bottom of an item's panel, lists what changed and when, newest first. It needs a vault kept in Git. (#515)
- **Code Only for a message sent mid-turn.** Its **Rewind** button now offers to put the files back too. That undoes the file changes of the whole turn, not just those after the message, and the dialog says so. (#492)

### Changed
- **Claude's questions show one at a time.** When Claude asks several at once, the card says **1 of 3** and has arrows, **Next**, and **Skip** for just the question shown. Set `claudeSessions.chatQuestionLayout` to `stacked` to see them all at once, as before. (#483)
- **Vault edits save much faster**, and an item's lists open at once. In a test vault of 620 items, a change was written in under 0.2 seconds instead of almost 3. (#511, #544)
- **Sessions given the agent vault server are told to read the vault's `PROTOCOL.md`** before they first write to the vault, in Claude Code and Copilot CLI. A worker started with **Default (no agent)** gets the file's full path in its first message. (#514, #544, #546)
- **`opus` and `sonnet` stand for Opus 5.6 and Sonnet 5.6**, as in Claude Code 2.1.354, so the effort chip shows the level or limit set for those models. If your Claude Code still runs these names on the 5.5 models, use the full model name in your Claude Code settings. (#491)

### Fixed
- **Text from a session, a vault item or a message can no longer run a command** when `claude` or `copilot` is a script on Windows, such as the `claude.cmd` that npm installs. Messages also arrive whole, where an `&`, a `%`, a quote or a line break could cut them short. With a script you wrote yourself, most messages go in a file that the session is told to read, and a few starts are refused with the reason. The guide has a section on it, with one case SessionsAI can't see. (#519, #529, #538, #541)
- **Copy Resume Command leaves out a folder whose path a shell could act on**, such as one with a `$` or `!`, and says so. (#536)
- **A message to a terminal that starts with a dash**, such as a list, reaches Claude Code as text. It used to end with "unknown option". (#543)
- **Messages Claude Code never ran come back to the message box** when its process ends. With **Send now**, or when Claude Code was in a turn of its own, such as for a background task's result, one could be lost, or one that had run could come back. (#518, #537)
- **A message no longer shows twice** when Claude Code takes it in during a turn of its own. (#540)
- **The last reply stays on screen after End chat.** It used to disappear for a moment. (#509)
- **Logged messages no longer flicker.** Your prompt and Claude's reply stay still when they are written to the session's log. (#493)
- **A subagent that the session resumes shows as running again**, in the Live notice and in Session details. (#542)
- **The effort chip keeps the level a running chat was started at** when you switch models. A chat you carry on in a terminal picks up from there when you come back to the tab. (#497)
- **Transcripts, the sidebar and the Overview keep up while another session is writing.** They could stop updating until that session paused; now they update within about 5 seconds. (#503)
- **The keyboard stays on a waiting card.** Allow, Deny and the other buttons keep it when the card or the page is drawn again, a Deny note you are typing is kept, and the message box no longer covers the button you Tab to. (#496, #506, #525, #534)
- **The keyboard returns to the session's card** after a list or box opened from its right-click menu. (#531)
- **A menu opened while a new transcript tab is loading stays open.** (#499)
- **The keyboard in the Agent Vault view and item panels.** The arrow keys no longer move to a heading or row you can't see, and after a list or question the keyboard is back on the control you opened it from. (#500, #505, #510, #528)
- **Text typed for one vault's item asks before it goes to another vault.** After a change of vault folder, a comment could be added to a different item with the same key. (#488)
- **Workers and their worktrees go by vault, not just by item key.** After a change of vault folder, SessionsAI could offer to remove the worktree of an item that was still open in the first vault. Worktrees made by older versions are listed unticked, as **status not known**. (#526, #530)
- **Removing a worker's worktree says more**: when an interrupted removal left a folder behind, and when a removal is slow. (#487)
- **Vault edits stay out of your other Git repositories** when Git itself started VS Code, such as to write a commit message. (#533, #535)

## [0.6.101](https://github.com/rellik92j/sessionsai/releases/tag/v0.6.101) - 2026-12-21 (preview)

An agent vault is a folder where agents track their work items. SessionsAI can now show and edit those items, and start sessions on them. It is off until you set `claudeSessions.agentVault.folder`. It also needs a newer VS Code: 1.123 or later.

### Added
- **Agent Vault view**, under **Sessions** in the side bar. It lists the items that are ready to pick up, then every item by status, with a filter box, project chips and what each item is waiting on. It follows the vault as agents write to it. **Pick Vault Folder…** in the view sets the folder. Vaults with more than 500 items show in full; that has been checked by automated tests only so far. (#444, #446, #450, #453, #457, #482)
- **A panel for each vault item.** Click a row, or run **SessionsAI: Open Agent Vault Item…**, to read an item with its latest HANDOFF pinned at the top, its description, dependencies, links and comments. (#448, #449)
- **Edit and comment on a vault item from its panel**: status, priority, assignee, labels, summary and description. If an agent changes the same field while you edit, the panel asks before it overwrites. Comments are signed with the name in `claudeSessions.agentVault.commentAuthor` (`user` by default). (#455, #459, #462)
- **Start a Worker** on a ready item, from its row, its panel or the Command Palette. It starts a Claude Code session that claims the item and works on it, in a git worktree of its own and as the agent you pick, in a Chat here tab or a terminal. It asks first when 85% of your 5-hour plan usage or 97% of the weekly one is used; both thresholds are settings. (#460, #470)
- **Remove a finished worker's worktree.** Once the worker's item is done or disregarded, SessionsAI offers to remove the worktree it made, and **SessionsAI: Remove Finished Worker Worktrees…** does it at any time. It keeps a worktree with uncommitted changes, an open pull request or commits found nowhere else. Gitignored files in the worktree go with it. This is new: it has not yet been tried in a real VS Code window, with the real GitHub CLI, or with git older than 2.55. (#469)
- **Sessions and vault items link to each other.** A session's row and transcript show the item it worked on, and an item's panel lists its sessions, for Claude Code and Copilot CLI. Search for `vault:` and an item's key, such as `vault:SA-12`, in the sidebar or **Search Sessions…** to list them. (#458, #461, #464, #471)
- **The agent vault server for sessions SessionsAI starts.** Turn on `claudeSessions.agentVault.giveToSessions` to give Claude Code and Copilot CLI sessions the vault's MCP server that comes with SessionsAI. It replaces any `agent-vault` server in your own config for those sessions. (#441, #442, #443, #445, #480)
- **Code Only in Rewind** puts the files back and leaves the conversation as it is. A rewound prompt's images now return to the message box with its text, and typing `/rewind` points you to the Rewind button. (#400)
- **Rewind to a message sent mid-turn.** A message Claude read while it was working has a **Rewind** button too, for the conversation only. (#429)
- **Rewind says what happens to background tasks** that are still running, and offers **Stop Them and Rewind** for shells started since the prompt. Agents that a rewind stopped are no longer listed as running. (#437, #475)
- **Skills in the / menu of Copilot CLI Chat here tabs**, your own and the project's, at the start of a message or later in it. (#401, #414)
- **Copilot CLI subagents** show as cards with their prompt, reply, model and **Open run**, and in Session details, as Claude Code's do. Their messages are no longer mixed into the main reply. (#406)
- **Copilot CLI to-do lists** in Session details and Chat here's to-do panel, including **Blocked** items. This needs VS Code 1.148 or later. (#425)
- **SessionStart hook output** is one collapsed row at the top of the reply, in every transcript. In Chat here it no longer moves down during the reply and disappears at the end. (#430)

### Changed
- **SessionsAI needs VS Code 1.123 or later** (it was 1.90). Older versions stay on the last release that supports them. (#440)
- **Copilot CLI Chat here tabs keep one process running** instead of starting one for each message. A permission mode change applies to the next tool call, even mid-reply, and **Stop** ends the turn without ending the process. With a Copilot CLI version this has not been tested with, the tab says so and runs one process per message as before. **Rename Session…** ends an idle chat first; your next message picks the session up again. (#417, #423)
- **You can pick another effort level when managed settings set one.** The effort chip starts on the managed level and is no longer locked to it; a managed maximum still applies. (#479)
- **The mode, model and effort chips follow all managed settings**, including those from claude.ai, a macOS profile or the Windows registry, not only the managed settings file. This has not been tried on a managed machine. (#421)
- **Continuing or sending to Copilot CLI with a model and effort** offers Copilot CLI's own effort levels, and skips that step for Auto, which takes none. (#412)
- **Messages from other agents in a Copilot CLI session** are marked **agent message** and no longer count as your prompts. (#424)
- **Claude Opus 5.6 and Sonnet 5.6 have their own prices** in cost estimates. (#477)

### Fixed
- **Rewind works after a slash command or a message sent mid-turn.** Claude Code refused every rewind until you sent another prompt. (#413)
- **Rewound prompts stay out of handoffs and the sidebar**: the prompt count, the last prompt and search. Turns after a `/compact` that a rewind cut no longer show in the transcript. (#397, #402)
- **The keyboard stays in the Chat here message box** after **Send now**, after you answer a permission card, and when you alt-tab away and back. (#428)
- **The / menu closes** when you send a slash command with Enter. (#419)
- **MCP prompts in the / menu show their descriptions**, and prompts with a `/` in their name are listed. Skills synced from claude.ai keep their description after your first message. (#408, #420, #422)
- **A session continued in a new Chat here tab keeps its name** on the tab, where it could show the first prompt. (#410)
- **The Copilot CLI effort chip is greyed out for Auto** typed in any case, such as `AUTO`. (#396)
- **The spend note in the Plan usage tooltips** reads as plain text, without raw link markup. (#426)

## [0.6.100](https://github.com/rellik92j/sessionsai/releases/tag/v0.6.100) - 2026-12-08 (preview)

### Added
- **Continue in a new Chat here tab.** **Continue in New Session with Tool or Model…** and the message box's targets list **Chat here** (**New Chat here session** in the box) for sessions from every tool. It opens a new transcript tab in the session's folder and sends it the handoff at once. The new session is named "Continued: <title>", as the terminal one is. (#348, #363)
- **Start a new GitHub Copilot CLI session in Chat here.** **New Session, Chat Here (GitHub Copilot CLI)** is in the sidebar's **…** menu and the Command Palette. The tab starts the session with your first message. (#377)
- **Pick the model in Copilot CLI Chat here tabs.** A model chip beside the permission chip offers Default, Auto and the models your Copilot CLI knows, and ends in **Other model…** for an id the list lacks. When Copilot CLI refuses a model, the chip goes back to one it took, never to one it has refused, and the message returns to the box. If only Auto has worked, the open list says your account may allow only Auto. A new tab no longer starts on a model the account has lost. (#352, #360, #362, #364, #366, #369)
- **Pick the reasoning effort in Copilot CLI Chat here tabs**, next to the model: **Default**, **None**, **Minimal**, **Low**, **Medium**, **High**, **Extra high** or **Max**. It is greyed out while the model is Auto, which takes no level. If a model refuses the level, the tab goes back to **Default** and says so. (#392)
- **Continue in terminal from a Copilot CLI tab**, in the ⌃ menu next to Send, with the tab's model. The tab shows **Show Terminal** and **Back to chat here** while the session is out, as a Claude Code tab does. (#351, #352)
- **Chat here knows the open file and your selection.** In a Claude Code tab, a chip above the message box shows the file you have open and the lines you have selected, and they go with your next message, as in Claude Code's own extension. Its **×** leaves them out of that message; `claudeSessions.chatEditorContext` turns it off. (#357)
- **Tokens and estimated cost for Copilot CLI sessions**, on their cards, in the transcript's tiles and per prompt, and in the Overview, from the AI credits the log records. The figure is labelled **Estimated cost**: plan allowances and discounts are not taken off. (#384)
- **Rename GitHub Copilot CLI sessions** with **Rename Session…** in the sidebar's right-click menu, the transcript's pencil or the Command Palette. It is refused while Copilot CLI has the session open. (#393)
- **Images in Copilot CLI prompts show as thumbnails** in the transcript, and a prompt that was only an image now shows. (#394)
- **Search filters work on Copilot CLI sessions.** `file:`, `skill:` and `has:` match them, and a Copilot CLI session that opened a pull request gets the PR badge and **Open Pull Request**. (#349)

### Changed
- **The one-click Continue in New Session opens a Chat here tab** with the handoff, for sessions from every tool. To continue in the session's own tool as before, set `claudeSessions.continueInNewSessionTarget` to `sameTool`. (#355)
- **Skills count only when they were used.** The Session details panel's Skills list, the `skill:` filter and a handoff's skills line leave out skill calls that failed, were refused or never finished. A skill you typed as `/name` counts too, in Claude Code and Copilot CLI sessions, and a Copilot CLI plugin skill is listed once, as `<plugin>:<skill>`. (#354, #356, #358, #367, #368, #371, #372, #373, #374, #375)

### Fixed
- **A queued message's Edit, Remove and Send now work while a reply streams.** A click could be lost when a streamed line arrived during it. (#381)
- **A message sent while Chat here restarts Claude Code starts a new process.** It no longer ended with "Claude Code stopped in the middle of the turn (exit code 0)" and the message back in the box. (#383)
- **Text from a session cannot run in your shell** when SessionsAI types a GitHub Copilot CLI command into a terminal. A model id, a session title, the temp folder's path and a short message are checked or carried in a file, and a temp folder a shell would act on is refused with a message saying why. (#359, #361, #365, #370)
- **Copilot CLI session names saved over several lines** show in the sidebar and transcript, instead of the summary or first prompt. (#391)
- **A skill's text that Copilot CLI injects is no longer shown as your prompt** or counted among the session's prompts. (#389)

## [0.5.0](https://github.com/rellik92j/sessionsai/releases/tag/v0.5.0) - 2026-12-07

The first regular release since 0.4.17. Below is everything that changed since 0.4.17, as one set of changes. It includes all that the 0.5.100 to 0.5.104 pre-releases brought, for anyone who stayed on regular releases.

### Added
- **Pre-release versions.** SessionsAI has a pre-release channel. On its page in the Extensions view, select **Switch to Pre-Release Version** to get new features before they reach a regular release, and **Switch to Release Version** to go back. A pre-release's version number ends in 100 or more. (#199)
- **Rewind Chat here to an earlier prompt, with its files.** Each prompt in a Claude Code transcript that can Chat here has a **Rewind** button at the left of its header, shown on hover or keyboard focus. It does what `/rewind` does in a terminal: a dialog lists the files Claude changed since that prompt and offers **Conversation and Code** or **Conversation Only**, then the conversation goes back to before the prompt and its text returns to the message box to edit and send again. Chat here now starts Claude Code with file checkpoints on, so edits made in a chat can be put back. (#343, #345)
- **Continue in terminal, and come back.** A Claude Code transcript's ⌃ menu next to Send has **Continue in terminal**. It ends the tab's chat and resumes the session in a terminal with the tab's model and effort, beside the transcript or in the panel (`claudeSessions.terminalLocation`). While the session is out, its tabs show **Show Terminal** and **Back to chat here**, which asks Claude Code in the terminal to exit and picks the session up in Chat here again. (#325, #327)
- **See and change a file edit before you allow it.** In Chat here, the permission card for a Claude Code Edit or Write has **View diff**, which opens the file as it is beside the file with Claude's change, and **Edit, then allow**, which makes the right side editable. Press **Allow with my edits** and the edit runs with your text. An edit you changed, here or in the Claude Code extension's own diff, is marked **edited by you** in the transcript and shows the text that was written. (#193, #194, #197)
- **@-mentions in Chat here.** Type `@` at the start of the message box or after a space to list the session folder's files and folders (honouring `.gitignore` in a git repository), then pick one to put `@path` in the box. Copilot CLI tabs have it too, leaving out paths with a space or an `@`. (#192, #195, #336)
- **Pick the effort level in Chat here**, next to the model: **Default**, low, medium, high, **Extra high** or max. A change applies from your next message without restarting Claude Code. (#205)
- **Choose how Claude goes on after a plan.** A plan card offers **Approve and use Auto**, **Approve and accept edits** and **Approve and ask me**, as Claude Code's terminal does. The highlighted button is the mode the chat was in before you picked Plan. (#211, #226)
- **Skills and commands in the middle of a message.** A `/` at the start of a word later in the message opens the / menu with your skills and the folder's, your own and plugins' commands. Picking one replaces just that word. (#217, #338)
- **Stop one subagent, or one background shell.** A running subagent has its own **Stop** on its transcript card, its row in Session details, its line in the Live notice and its **Open run** tab; it and any subagents it started stop, and Claude's turn carries on. A background shell Claude started, such as a watcher or dev server, has a **Stop** on its line in the Live notice. (#301, #307, #308, #314, #316)
- **Message a running background subagent** from its **Open run** tab. What you send reaches the subagent through the main session, and the run shows it marked **passed on mid-run**. (#297, #318)
- **Each subagent's model and effort**, as a chip such as `Opus 5.5 · med` on its card, its Session details row, its Live notice line and its **Open run** tab. (#296, #299, #303, #304)
- **Open one edit in VS Code's diff editor.** An Edit, MultiEdit or Write row in a transcript has **Open diff**, which opens that edit beside the transcript, with the whole file before and after when the log has it. (#238, #289, #293)
- **Review all changes.** The Files changed heading in Session details opens every file the session changed in VS Code's multi-file changes editor. (#280)
- **API spend, Usage spend and Extra usage on the Plan usage line.** A Claude Code login billed through the Claude API (an API key, a Console login, Amazon Bedrock or Google Vertex AI) sees **API spend**, this computer's cost this month at list prices, with an optional limit in the new `claudeSessions.apiSpendLimitUsd` setting. A Team or Enterprise seat billed by usage sees **Usage spend**. A plan with paid extra usage gets an **Extra usage** row. A per-model weekly limit, such as "Weekly Opus", shows as its own row. Monthly figures reset when Anthropic's billing month does, at 00:00 UTC on the 1st. (#198, #201, #230, #235, #324)
- **Keep warm for a custom time**, from 1 minute up to 24 hours, at the end of the Keep Prompt Cache Warm menu. (#253, #255)
- **Settings and Permission Mode for New Chats…** at the end of the Sessions view's … menu, and in the command palette. (#231)
- **A wider Session details panel.** Drag its left edge, up to half the tab; the width is kept in the new `claudeSessions.transcriptDetailsWidth` setting. (#330)
- **The session's permission mode on the transcript's top bar**, after the model. (#331)
- **Paste as Plain Text** in the message box's right-click menu. (#242)

### Changed
- **Chat here starts in your Claude Code settings' permission mode.** `claudeSessions.chatPermissionMode` has a new value, `claudeCode`, and it is now the default (it was `ask`). A chat starts in the mode `permissions.defaultMode` gives in your Claude Code settings, or Ask me when none sets one. If you relied on every chat starting in Ask me, set `claudeSessions.chatPermissionMode` to `ask`. (#215, #232, #233)
- **The mode, model and effort pickers are compact chips in the message box.** They sit in a toolbar along the bottom of the box beside Send, as wide as what they show, and start on what the session last ran in. The row above the box holds the chat's state, with Stop and icon-only **Remote Control** and **End chat**. Before the first message they show what your Claude Code settings give, marked **(Claude Code default)**. (#240, #269, #329)
- **The effort chip shows the level Claude Code really runs at**, following per-model levels under `modelSettings`, managed settings, `maxEffortLevel` and an organization's caps. (#229, #244, #249, #257, #261, #263, #265, #274, #279, #282)
- **File edits show as a line diff** in VS Code's diff colours, with the file's line numbers for Claude Code and the changed words marked. (#207, #224)
- **A commit opens in the multi-file changes editor** from Session details, each file as its own diff. Hover it for **Show commit message and stat**. (#204, #216)
- **Show this session's edits opens a side-by-side diff** of the file before the session's first change against after its last. (#239)
- **The / menu knows more skills sooner.** It lists your skills before a folder's first chat, picks up skills added since a folder's last chat, and marks plugin and claude.ai-synced skills as skills straight away. (#212, #236, #337, #339)
- **Rewound turns are left out of the transcript.** After a rewind, the turns cut away no longer show; one line marks where they were. (#342)
- **Logged questions, plans and denials read more clearly.** A question card shows the option picked, notes and why it went unanswered; a logged plan reads as a plan card; a tool call you denied reads as declined, with your note; a running foreground subagent shows as running. (#245, #246, #247, #248, #250, #258, #264)
- **Running subagents and the in-progress to-do stay in view** in Session details, instead of behind **Show N more**. (#306, #310)
- **A reopened tab follows a reply that is still finishing**, with Stop and Queue. (#256, #259)
- **Tooltips open below their element and stay while you hover them**, as VS Code's own hovers do. (#302, #317)
- **The transcript has one scrollbar beside Session details.** (#326)
- **The Still running notice fits a narrow or split editor.** (#237, #271)
- **The transcript follows VS Code's Reduce Motion setting** (`workbench.reduceMotion`). (#344)
- **Pasting Excel cells puts in the text, not a picture**, and so do Word, PowerPoint and OneNote. (#242)
- **Claude Opus 4.8 fast mode is costed at the standard rate**, following the synced price list. (#210)
- **A shorter Marketplace page, with a user guide.** The README is a short overview, and every feature and setting is described in a user guide linked from it. (#188, #190)

### Fixed
- **Running spinners keep turning** on subagents and tool calls when their row is redrawn. (#344)
- **Chat here keeps track of turns that involve subagents**: a subagent's hand-back is no longer taken for your message, and a background subagent still running in a terminal stays listed as running. (#251, #311, #319, #320, #321)
- **A message sent while the one before it is still being taken is kept**, queues on Enter, and never sends twice. (#283, #290)
- **Sent prompts no longer repeat below the reply in a new session's chat.** (#219)
- **A permission mode picked just before Send applies to that turn.** (#270)
- **An answered permission card for an MCP tool stays until its call has run.** (#254)
- **Question cards stay next to the text that asks them.** (#243)
- **A kept-warm session no longer says its prompt cache has expired.** (#218)
- **Compare with before the session** finds the file under any spelling of its path, and opens a text diff whatever your editor associations. (#202, #295)
- **Show this session's edits closes without asking to save.** (#294)
- **Picking a file in the @ menu at the end of a line keeps the cursor on that line.** (#223)
- **The transcript's top bar shortens figures instead of cutting them off.** (#191)
- **The Plan usage line no longer draws a large empty block** for a login with no plan limits. (#198)
- **Quote in reply and Jump to latest stay opaque on hover.** (#206)
- **The note about images names the ⌃ menu next to Send.** (#187)

## [0.5.104](https://github.com/rellik92j/sessionsai/releases/tag/v0.5.104) - 2026-12-06 (preview)

### Added
- **Rewind Chat here to an earlier prompt, with its files.** Each prompt in a Claude Code transcript that can Chat here has a **Rewind** button at the left of its header, shown on hover or keyboard focus. It does what `/rewind` does in a terminal: a dialog lists the files Claude changed since that prompt and offers **Conversation and Code** or **Conversation Only**, then the conversation goes back to before the prompt and its text returns to the message box to edit and send again. Rewind is greyed out, with the reason in its tooltip, while a turn runs, a permission card waits or messages are queued. Chat here now starts Claude Code with file checkpoints on, so edits made in a chat from this version can be put back. (#343, #345)
- **The @ menu in Copilot CLI tabs.** A Copilot CLI Chat here tab now offers the `@` file menu too. Files whose path has a space or an `@` are left out, since Copilot CLI cannot read them from a mention. (#336)
- **Your own commands in the mid-message / menu.** A `/` later in a message now offers the folder's, your own and plugins' commands as well as skills. Claude Code's built-in commands and MCP prompts still run only at the start of a message. (#338)

### Changed
- **Rewound turns are left out of the transcript.** After a rewind (from Chat here, `/rewind` in a terminal, or a resume at an earlier point), the turns cut away no longer show above the new prompt. One line, such as "Rewound: 1 later prompt left out of the conversation", marks where they were. (#342)
- **Plugin and claude.ai-synced skills show as skills before the first message.** The `/` menu marks an installed plugin's skills and the skills claude.ai syncs for your account as skills straight away, and offers them after a mid-message `/`, instead of listing them as commands until the first reply. (#337, #339)
- **The transcript follows VS Code's Reduce Motion setting.** With `workbench.reduceMotion` on, spinners in the transcript and sidebar show a still filled circle instead of a frozen arc; with it off they keep turning whatever the system says; `auto` follows the system. (#344)

### Fixed
- **Running spinners keep turning.** The spinners on running subagents and tool calls in the transcript and Session details no longer look stuck part-way round when their row is redrawn. (#344)

## [0.5.103](https://github.com/rellik92j/sessionsai/releases/tag/v0.5.103) - 2026-12-05 (preview)

### Added
- **Continue in terminal, and come back.** A Claude Code transcript's ⌃ menu next to Send has **Continue in terminal**. It ends the tab's chat and resumes the session in a terminal with the tab's model and effort, while the tab stays open with your unsent text. With `claudeSessions.terminalLocation` set to `editor` (the default) the terminal opens as a tab beside the transcript; with `panel` it opens in the panel. Either way it takes the keyboard. While the session is out, its tabs show **Show Terminal** and **Back to chat here**, which asks Claude Code in the terminal to exit (or, mid-reply, offers **Exit When Done** or **Close Terminal Now**) and picks the session up in Chat here again. (#325, #327)
- **Stop one subagent.** A running subagent has its own **Stop** on its transcript card, on its row under Subagents in Session details, on its line in the Live notice and beside Send in its **Open run** tab, a nested subagent's card in its parent's run included. After you confirm **Stop Subagent**, that subagent and any it started stop, and Claude's turn carries on. The card then reads **Stopped before it replied.** and its row is tagged **Stopped**. Stop needs the session's Claude Code chat running in this window. (#301, #308, #316)
- **Stop a background shell.** A background shell Claude started, such as a watcher or a dev server, has a **Stop** on its line in the Live notice. After you confirm **Stop Shell**, only that shell ends. (#307, #314)
- **Message a running background subagent.** A background subagent's **Open run** tab has a message box. What you send goes to the subagent through the main session (a short turn), and the run shows it as a prompt marked **passed on mid-run**. The box is off, and says why, for a foreground subagent, a finished one, or a session not running in Chat here in this window or also open in another Claude Code process. (#297, #318)
- **Each subagent's model and effort.** A chip such as `Opus 5.5 · med` shows on a subagent's card, its row under Subagents in Session details, its line in the Live notice and its **Open run** tab's header, from what its latest request ran on. Hover it for the full model id and level. In a narrow column the card keeps its line whole and **Stop** and **Open run** show as icons. (#296, #299, #303, #304)
- **Review all changes.** The Files changed heading in Session details has **Review all changes**, which opens every file the session changed in VS Code's multi-file changes editor, each with its whole change in the session. A file whose log lacks what that needs is named in a message instead. (#280)
- **Per-model weekly limits on the Plan usage line.** If your plan has a weekly limit for one model, the line shows it as its own row, such as "Weekly Opus", with its %, bar and reset time, once that model has some use that week. (#324)
- **Keep warm for a custom time.** The Keep Prompt Cache Warm menu ends with **Keep warm for a custom time…**, which takes a number of hours (`2`, `1.5`, `3h`), from 1 minute up to 24 hours, and shows the end time and estimated cost as you type. (#253, #255)
- **A wider Session details panel.** Drag the panel's left edge, or use the arrow keys on it, to make it wider, up to half the tab; double-click it to reset. The width is kept in the new `claudeSessions.transcriptDetailsWidth` setting, the same in every transcript tab. (#330)
- **The session's permission mode on the transcript's top bar**, after the model, named as the Chat here mode picker names it. (#331)
- **Paste as Plain Text.** The message box's right-click menu has **Paste as Plain Text**, next to Cut, Copy and Paste. (#242)

### Changed
- **The Chat here pickers sit in the message box.** The mode, model and effort chips are now in a toolbar along the bottom of the message box, beside Send. The row above the box holds the chat's state on one line, with Stop and the now icon-only **Remote Control** and **End chat** buttons. A split editor gets a narrower layout. (#269)
- **The Chat here pickers start on what the session last used.** Opening a Claude Code session in its transcript starts the mode, model and effort pickers on what the session last ran in, rather than the defaults. (#329)
- **The effort chip shows the level Claude Code really runs at.** It follows a per-model level under `modelSettings` (alias keys such as `opus` included), shows a managed-settings level as winning, marked **(managed settings)**, shows a `maxEffortLevel` cap and an organization's per-model cap, and no longer shows your top-level `effortLevel` for newer models that ignore it. **Default** on the chips names the level and model Claude Code applies, and picking **Default** again returns a running chat to your settings' level. (#244, #249, #257, #261, #263, #265, #274, #282)
- **Tooltips open below their element and stay while you hover them**, in the sidebar, transcript tabs and overview, as VS Code's own hovers do, so a large pointer no longer covers them. (#302, #317)
- **The transcript has one scrollbar beside Session details.** With the panel open, the conversation scrolls in its own area, with its scrollbar at the panel's left edge instead of beyond it. (#326)
- **Logged questions show more of what happened.** A question card in a transcript shows the preview of the option picked and any notes, a reply typed instead of picking, a request for more questions, an idle timeout, and why a question went unanswered (skipped, replied in chat or dismissed). (#247, #258, #264)
- **A logged plan reads as a plan card**, approved or not, with the mode it was approved into, instead of a raw tool row. (#250)
- **A tool call you denied reads as declined** in the transcript, with your note, instead of as failed; so does an edit you kept as it was. (#245, #248)
- **A running foreground subagent shows as running** on its transcript card, instead of "No reply recorded." (#246)
- **Running subagents and the in-progress to-do stay in view** in Session details' Subagents and To-dos lists, instead of past the eighth row behind **Show N more**. (#306, #310)
- **A reopened tab follows a reply that is still finishing.** If you close a Chat here tab mid-reply and open the session again, the new tab shows the reply finishing, with Stop and Queue, and notifies you when it ends out of view. (#256, #259)
- **The effort quick pick names xhigh "Extra high"** in New Claude Code Session and Continue, as the chip does. (#279)
- **The short Still running rows show in an ordinary split editor**, not only a very narrow one. (#271)
- **Pasting Excel cells puts in the text, not a picture.** When the clipboard has text beside an image, as Excel, Word, PowerPoint and OneNote give, the text goes in. (#242)

### Fixed
- **Question cards stay next to the text that asks them** when a turn asks more than one question. (#243)
- **Chat here keeps track of turns that involve subagents**: a subagent's hand-back is no longer taken for your own message, and a turn a background agent's report starts counts as running. (#251)
- **An answered permission card for an MCP tool stays until its call has run.** (#254)
- **A permission mode picked just before Send applies to that turn.** (#270)
- **A message sent while the one before it is still being taken is kept**, and queues on Enter, and never sends twice. (#283, #290)
- **Open diff and Show this session's edits always open beside the transcript**, not in a third group. (#289)
- **Show this session's edits closes without asking to save**, when it lists the edits as text. (#294)
- **Compare with before the session finds the file under any spelling of its path**, such as a Windows short name, a junction or a symlinked folder, instead of showing an empty left side. (#295)
- **Open diff never shows another edit's change** when a rewritten log moved the edit's result. (#293)
- **A subagent no longer shows twice in Session details** when its run id arrives while the pointer is over the list. (#311)
- **A background subagent stays listed as running** when it is still running in a terminal after Chat here resumed the session, and after you resume it yourself in Claude Code. (#319, #320, #321)

## [0.5.102](https://github.com/rellik92j/sessionsai/releases/tag/v0.5.102) - 2026-12-01 (preview)

### Added
- **Open one edit in VS Code's diff editor.** An Edit, MultiEdit or Write row in a transcript has **Open diff** at the right of its Change label. It opens that edit in VS Code's diff editor beside the transcript, titled with the file and which of the session's edits of it this is, such as "app.ts, edit 1 of 2". When Claude Code logged the file as it was before the edit, the diff shows the whole file before and after; otherwise it shows the replaced text against the replacement, and the title ends with "changed text only". It needs neither git nor the file on disk. (#238)
- **Settings and the new-chat permission mode from the sidebar.** The Sessions view's … menu now ends with **Settings**, which opens SessionsAI's settings, and **Permission Mode for New Chats…**, which lists **Claude Code's settings** (with the mode they give right now) and each permission mode, the current one marked. A pick sets `claudeSessions.chatPermissionMode` in your user settings and applies to chats started after it. Both are in the command palette too. (#231)

### Changed
- **Compact mode, model and effort pickers.** In Chat here, the permission mode, model and effort pickers are now chips as wide as what they show, such as "Auto", "Opus 5.5" and "Medium", so the chat bar no longer wraps at ordinary widths. Click a chip, or press Enter, Space or Down Arrow on it, to open its list. "(Claude Code default)", "(last used)" and a model's full name show in the list and in the chip's tooltip. Model names are shortened readably, Amazon Bedrock and gateway model ids included, and the effort level Claude Code calls `xhigh` now reads **Extra high**. (#240)
- **Show this session's edits opens a side-by-side diff.** In Session details, this action on a changed file now opens VS Code's diff editor beside the transcript: the file just before the session first changed it against the file as the session's last change left it, with the file's syntax highlighting and no git needed. It is now offered for a file the session wrote whole, too. When the log does not record the file before the edits, it opens the list of edits as before, with a line at the top saying why. The tooltips of this action and **Compare with before the session** now say how the two differ. (#239)
- **The / menu picks up skills added since a folder's last chat.** A skill added to a folder that already had a chat showed in the / menu only after a message was sent. Opening the menu now also checks the folder's list with Claude Code in the background, once per window, and the menu updates in place. (#236)

### Fixed
- **Chat here follows your Claude Code settings' permission mode after an update.** After updating SessionsAI with **Restart Extensions** rather than reloading the window, VS Code kept the old default of `claudeSessions.chatPermissionMode`, so new chats started in Ask me even when your Claude Code settings named another mode. Only a value you set yourself now overrides Claude Code's settings. When Claude Code starts a chat in another mode than its settings give, such as Auto it refused, the chat says so. (#232)
- **The mode picker's tooltip names no settings file for a mode Claude Code chose itself.** When Claude Code reports a different mode from the one your settings files give, the tooltip says so instead of naming the file. (#233)
- **A plan card in a chat started in Plan by the setting leads with Approve and ask me.** Its main button could be the mode an earlier Plan pick in the same tab had been made over, such as **Approve and use Auto**. (#226)
- **The monthly spend starts again at 00:00 UTC on the 1st.** On the Plan usage line, the monthly spend and the **Extra usage** row reset at local midnight. They now reset when Anthropic's billing month does, and show that moment in your local time, such as "resets Dec 31, 5:00 PM" in UTC-7. This month's total counts each request in its UTC month. (#230)
- **The Extra usage row says reached only with a monthly limit**, as Claude Code's `/usage` does, and then reads "$X of $Y". An organisation's spend cap that has been reached now shows as reached too. (#235)
- **A picked effort level is no longer lost on an older Claude Code.** When Claude Code refused to change the effort level during a turn, a permission mode change in that turn could cancel the restart at the new level. The restart now always happens after the turn, and also when Claude Code does not answer the change within 10 seconds. (#229)
- **The Still running in this chat notice fits a narrow editor.** In a split editor each row stays on one line: the current step is hidden (hover the name to see it), and **Open run** shows as its icon. (#237)
- **Picking a file in the @ menu at the end of a line keeps the cursor on that line.** It used to land at the start of the next line. (#223)
- **Long file edits open faster in a transcript**, and a new empty file reads "(empty file)" under its Change label. (#224)

## [0.5.101](https://github.com/rellik92j/sessionsai/releases/tag/v0.5.101) - 2026-12-01 (preview)

### Added
- **Choose how Claude goes on after a plan.** In Chat here, a plan card now offers **Approve and use Auto**, **Approve and accept edits** and **Approve and ask me**, as Claude Code's terminal does, instead of a single **Approve plan** that always went back to Ask me. The highlighted button is the mode the chat was in before you picked Plan. The mode picker switches at once, without restarting Claude Code, and the card says which mode Claude went on in. Auto is left out once Claude Code has refused it in that chat. (#211)
- **Skills in the middle of a message.** In Chat here, a `/` at the start of a word later in the message, as in "tidy this up following /my-style", opens the / menu with your skills only. Picking one replaces just that word and keeps the rest of the message. Claude reads a skill named anywhere in the message and loads it itself. (#217)

### Changed
- **Chat here starts in your Claude Code settings' permission mode.** `claudeSessions.chatPermissionMode` has a new value, `claudeCode`, and it is now the default (it was `ask`). Until you pick a mode, a chat starts in the mode `permissions.defaultMode` gives in your Claude Code settings, or Ask me when none sets one. If you relied on every chat starting in Ask me while your Claude Code settings name another mode, set `claudeSessions.chatPermissionMode` to `ask`. Before the first message, the mode, model and effort pickers show what your Claude Code settings give, marked **(Claude Code default)**, and hovering says which file or environment variable it came from. (#215)
- **The / menu lists your skills before a folder's first chat.** In a folder where no chat had run yet, a new session's tab included, the / menu showed only Chat here's own commands until the first message. It now starts with the list from another folder, marked "Not yet confirmed for this folder", and within a few seconds of opening it, asks Claude Code for this folder's own list without starting a session. (#212)
- **Claude Opus 4.8 fast mode is costed at the standard rate**, following the synced price list. (#210)

### Fixed
- **Show commit message and stat closes without asking to save.** The commit's message and stat now open read-only, so closing the tab, or closing all editors, no longer asks whether to save changes you never made. (#216)
- **A kept-warm session no longer says its prompt cache has expired.** While Keep warm runs, the line under the message box counts the cache as warm until its last refresh lapses, as the cache tile already did, and Send no longer defaults to a handoff because of it. (#218)
- **Sent prompts no longer repeat below the reply in a new session's chat.** In a tab started with **New Session, Chat Here (Claude Code)**, every prompt sent could show again under Claude's latest reply as a pending bubble, one more after each turn. A sent prompt is now dropped once the session log has it. The cause wasn't reproduced, so if it happens again, the **SessionsAI Chat** output channel has a line to include in a report. (#219)

## [0.5.100](https://github.com/rellik92j/sessionsai/releases/tag/v0.5.100) - 2026-11-30 (preview)

### Added
- **Pre-release versions.** SessionsAI now has a pre-release channel, and this is its first version. On SessionsAI's page in the Extensions view, select **Switch to Pre-Release Version** to get new features before they reach a regular release, and **Switch to Release Version** to go back. A pre-release's version number ends in 100 or more. (#199)
- **See and change a file edit before you allow it.** In Chat here, the permission card for a Claude Code Edit or Write has **View diff**, which opens the file as it is now beside the file with Claude's change, and **Edit, then allow**, which opens the same diff with the right side editable. Change it, then press **Allow with my edits**: the edit runs with your text, and Claude is told you changed it, though not how. If you change it back to the file as it is, nothing runs and the card says you kept the file as it is. (#193, #194)
- **@-mentions in Chat here.** In a Claude Code chat, type `@` at the start of the message box or after a space to list the session folder's files and folders (honouring `.gitignore` in a git repository). Keep typing to narrow the list, then use the arrow keys with Enter or Tab, or click, to put `@path` in the box; Claude Code reads the file along with your message. Copilot CLI chats have no @ menu. (#192, #195)
- **Pick the effort level in Chat here.** Next to the model in a Claude Code chat, pick **Default**, **low**, **medium**, **high**, **xhigh** or **max**. A change applies from your next message without restarting Claude Code, and a new session's tab starts on the level picked before the first message. The level the session last ran at is marked **(last used)**. (#205)
- **Edits you changed show what ran.** If you changed a Claude Code Edit or Write before allowing it, with **Edit, then allow** or in the Claude Code extension's own diff, its transcript row is marked **edited by you** and shows the text that was written, not Claude's proposal. So do the session's edits of that file in Session details. (#197)
- **API spend and Usage spend.** For a Claude Code login billed through the Claude API (an API key, a Console login, Amazon Bedrock or Google Vertex AI), the Plan usage line becomes **API spend**: what this computer's Claude Code sessions have cost this calendar month, at API list prices. Set a monthly limit with the new `claudeSessions.apiSpendLimitUsd` setting, or the line's **Set a monthly limit** link, to see it as a bar and a percentage. A Team or Enterprise seat billed by usage shows **Usage spend**, with Claude Code's own spend figure and limit when it reports them. (#198)
- **Extra usage on the Plan usage line.** If your plan has paid extra usage turned on, the line adds an **Extra usage** row after the 5-hour and weekly windows: this month's spend against your monthly limit, with a bar, and **reached** once the limit is hit. (#201)

### Changed
- **File edits show as a line diff.** An Edit or Write row opened in a transcript shows the change in VS Code's diff colours: removed and added lines with the unchanged lines around them, and the changed words within a line marked. For Claude Code the diff carries the file's line numbers. A long diff stops after 200 lines and says how many more there are, and a new file shows its lines as added. (#207)
- **A commit opens in the multi-file changes editor.** Clicking a commit in Session details opens each file it changed as its own diff, instead of one long text. Hover the commit for **Show commit message and stat**. (#204)
- **A shorter Marketplace page, with a user guide.** The README is now a short overview with new screenshots, and the detail of every feature and setting is in a user guide linked from it. (#188, #190)

### Fixed
- **The transcript's top bar shortens figures instead of cutting them off.** In a narrow editor, a figure that didn't fit was clipped mid-character, so "2.33M in" could read "2.33N". Figures are now shortened with an ellipsis, starting from the last one, and hovering a figure shows its full value. (#191)
- **Compare with before the session opens a text diff whatever your editor associations.** With Markdown files set to open in the preview (`workbench.editorAssociations`), it opened two previews instead of a diff. It now opens VS Code's text diff editor, and so do Chat here's new **View diff** and **Edit, then allow**. (#202)
- **The Plan usage line no longer draws a large empty block** for a login with no plan limits. It is one compact row. (#198)
- **Quote in reply and Jump to latest stay opaque on hover**, so the text behind them no longer shows through. (#206)
- **The note about images names the right menu.** It now says to pick Chat here in the ⌃ menu next to Send, not the ⌄ menu. (#187)

## [0.4.17](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.17) - 2026-11-30

### Added
- **Edit or remove a queued message.** In Chat here, a message typed while Claude or Copilot is working has **Edit** and **Remove** next to its **queued** pill. **Edit** puts it back in the message box, images included, so you can change it and send it again; **Remove** drops it. The running turn carries on and the other queued messages keep their places. (#170)
- **Send now.** In a Claude Code chat, a queued message also has **Send now** (the paper plane) while Claude is working. It goes to Claude Code at once: if a tool call is running, Claude reads it when that tool finishes and one reply answers both; otherwise it runs as its own turn as soon as the reply ends, ahead of the other queued messages. The bubble then reads **sent, reaches Claude after the running tool**, and the transcript shows it once, marked **sent mid-turn** when it joined the running turn. Images sent this way show in the transcript too. (#181, #182)
- **A / menu of slash commands and skills.** Type `/` at the start of an empty Chat here box to list the commands Chat here handles itself (`/rc`, `/clear` and their other names), then the slash commands and skills Claude Code reports for the folder, your project's own first. Each row shows the command's description and what it takes after its name; hover for the full description and its other names, which you can also type to find it. Keep typing to narrow the list, and use the arrow keys with Enter or Tab, or click, to put a command in the box. Nothing is sent until you send it, and a command typed out in full still goes with one Enter. The list is remembered per folder once a chat has run there. (#180, #183)
- **Claude's to-do list in Chat here.** When Claude keeps a to-do list while it works, it shows in a panel above the chat bar with "N of M done" and the item in progress, and updates during the reply. Click its top line to fold it. Recent Claude Code versions offer the to-do tools only for some models and accounts, so many chats show no list. (#177)
- **Hook notices in Chat here.** When one of your Claude Code hooks blocks something during a chat, a small line in the reply names the hook and its reason, such as "PreToolUse:Bash hook blocked this: …", and stays until your next message. A hook that fails gets a line with its exit code and error, and one that runs fine and prints something gets a quieter line. Needs Claude Code 2.1.89 or later; an older one chats as before, without the lines. (#177)
- **Quote in reply.** Select text in a transcript's conversation, or in a reply still streaming in, and click **Quote in reply** to put it in the message box as a quote, with an empty line after it for your answer. Offered wherever the tab has Chat here. (#171, #178)
- **Copy Log Path and Reveal Log in File Explorer.** A sidebar card's right-click menu gains **Copy Log Path** and **Reveal Log in File Explorer**. The ⌄ next to **Continue in new session** in a transcript now lists **Copy resume command** (showing the exact line it copies), **Copy log path** and **Reveal log in file explorer**. (#171, #178)

### Changed
- **A tool call a hook refused shows as declined.** In any Claude Code transcript, including sessions run in a terminal, a call a `PreToolUse` hook refused shows as **Declined by a hook**, not Failed, and the Session details panel no longer counts it as a failure. (#179)

### Fixed
- **Chat here keeps the project's MCP servers on Windows.** A Chat here session started from a workspace folder ran in a folder with a lowercase drive letter, so Claude Code didn't find the project's MCP servers, trust and allowed tools. It now starts with the drive letter in upper case. (#168)
- **Copy Resume Command uses an uppercase drive letter on Windows**, so the copied line pasted into cmd.exe finds the project's Claude Code settings too. (#174)
- **A queued Copilot CLI message no longer vanishes when Copilot clears its context.** When a Copilot CLI turn clears its context (after `/clear`, say), a message waiting behind it now keeps its **queued** pill and stays in the tab, and **Edit** and **Remove** go on working for the other queued messages. (#175)

## [0.4.16](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.16) - 2026-11-29

### Added
- **Start a Chat here session as an agent.** **New Session, Chat Here (Claude Code)** now asks which Claude Code agent the session starts as when the folder's `.claude/agents/` or your `~/.claude/agents/` has any, with **Default** for none; with no agents there is no extra step. The tab shows the agent you picked, and the session keeps it for every later message. (#165)
- **Pin a transcript's header.** The pin button in a transcript's top bar keeps the title, chips, stats tiles and Plan usage in view while the conversation scrolls beneath them, and a prompt you jump to from Session details lands just below them. Click it again to let the header scroll away. Pinning applies to every transcript tab and is remembered, as the new `claudeSessions.pinTranscriptHeader` setting. (#166)

## [0.4.15](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.15) - 2026-11-29

### Added
- **Start a new Claude Code session in a chat tab.** **New Session, Chat Here (Claude Code)**, the speech-bubble button at the top of the sidebar next to +, or the command palette, opens a tab for a brand-new session in your workspace folder (you pick one when several are open, or choose a folder when none is). Nothing runs until you send the first message, so closing the tab before then leaves nothing behind. The permission mode and model picked before that message are the ones the session starts with. Once Claude Code has started the session, the tab becomes its transcript, named after your first prompt, and the session shows in the sidebar by itself. (#160)
- **Pick the model in Chat here.** Next to the permission mode, the chat bar shows the model the chat runs on (hover it for the full name). Pick **Opus**, **Sonnet**, **Haiku** or **Fable** to switch from your next message, without restarting Claude Code; picked while Claude is replying, it applies once that reply is done. Later chats in the tab keep your pick. If Claude Code can't switch, the chat says why and stays on the model it had. (#163)
- **Notifications from Chat here.** When a reply finishes, or a permission, plan or question card waits for your answer, while the chat's tab isn't the active tab of a focused VS Code window, a notification says so and names the session. **Show** brings the tab back, or reopens the transcript if you closed it. Each reply and card is notified once, and a turn you stopped isn't. Copilot CLI chats notify when a reply finishes too. Turn it off with the new `claudeSessions.chatNotifications` setting. (#161)
- **Answer Claude's questions in Chat here.** When Claude asks you questions before it goes on (its AskUserQuestion tool, common when planning), they come as a card: each question with its choices, check boxes where more than one may be picked, and **Other** with a box for your own answer. **Send answers** sends them once every question has one; **Skip** lets Claude carry on without. Before, these showed as a permission card that Claude read as no answer at all. (#157)
- **Deny with a note.** A permission card has **Deny with note…**, and a plan card **Keep planning with note…**. Type in the box that opens and press Enter: Claude gets your note with the denial and can change course in the same turn. Escape or **Cancel** closes the box without answering. (#162)
- **Always allow, saved for the project.** When Claude Code offers to remember a rule for the project, a permission card also has **Always allow in settings.local.json** and shows the exact rule, such as `Bash(git tag *)`. Claude Code saves it to the project's `.claude/settings.local.json`, so later chats in that folder and Claude Code in the terminal don't ask again. Remove the rule from that file to take it back. If your project doesn't ignore that file, it shows in `git status`. (#154)

### Changed
- **Plan usage keeps itself current.** While a Claude Code transcript is open and in view, figures more than 15 minutes old are re-read by themselves, so working in a terminal no longer leaves them hours behind. A window whose reset time has passed shows as **reset** with an empty bar, and the top bar reads `5h reset`, instead of an old percentage. (#159)
- **Running subagents and shells take one line each on the Live notice**, like Claude Code's own agent list: the name, the current step (hover for all of it), how long it has run (hover for when it started) and, for a subagent, its tokens as Claude Code counts them, such as `↓ 27.4k`. Long steps no longer wrap the row. This applies to both **Live in a terminal** and **Still running in this chat**. (#158)

### Fixed
- **`/clear` no longer leaves the tab behind.** Sent from Chat here, `/clear` moved the chat to a new session while the tab went on showing the old one. Now `/clear`, `/reset` and `/new` stay in the message box, and the tab's note offers **Continue in new session** to start afresh. (#156)
- **A message you send shows once while Claude replies.** In any Chat here tab, a prompt could show twice until the reply ended. (#160)

## [0.4.14](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.14) - 2026-11-29

### Added
- **Send images with Chat here.** In a Claude Code session, paste a screenshot or other image into the message box (Ctrl+V, or Cmd+V on macOS), or drag an image file onto the box while holding **Shift**. Each image shows as a thumbnail above the box with an **×** to remove it, and goes to Claude with your next message; images can go without any text. The box takes PNG, JPEG, GIF and WebP, up to 10 MB each, 8 per message and 25 MB in all, and a line above the box says why anything else was not added. A message taken back unsent, with **Stop** say, brings its images back to the box with its text. Unsent images don't survive a window reload, though unsent text still does. Copilot CLI sessions don't take images, and the box says so. (#149)
- **Images in the transcript.** Images in your prompts show as thumbnails under the prompt, in the order you sent them, whether they went with **Chat here** or were pasted into `claude` in a terminal. Click one to open it full size; Escape or a click closes it. Thumbnails load as you scroll to them, so a session full of screenshots still opens quickly, even with a very large session log. An image that can't be shown shows as **[image]**. (#151, #152)

### Fixed
- **A prompt made only of images shows as a prompt of its own** in the transcript. Before, it was skipped and its reply was folded into the turn before. (#149)

## [0.4.13](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.13) - 2026-11-29

### Added
- **Keep a session's prompt cache warm.** If you'll come back to a Claude Code session later, click the **Prompt cache** tile, or the cache countdown in the transcript's top bar, while the cache is still warm, and pick **Keep warm for 30 min**, **1 hour**, **4 hours** or **until I stop**. Each choice shows about how many refreshes it takes and what they cost, next to what a cold resume would cost. While it runs, the tile says until when and what this run has spent, with a **Stop** button, and the top-bar timer reads "kept warm". It stops by itself when the time is up, before a refresh would go past the spend cap (`claudeSessions.keepWarm.spendCapUsd`, $1.00 a run by default), when the cache expired anyway, or when you close the window, and the tile says why. **Keep prompt cache warm…** is also at the end of the ⌄ menu next to **Continue in new session**. (#136)
- **Keep-warm from the sidebar, the Command Palette and the status bar.** Right-click a Claude Code session in the sidebar for **Keep Prompt Cache Warm…**, and **Stop Keeping Warm** while it's kept warm; its cache tag turns orange and reads "kept warm". **SessionsAI: Keep Session's Prompt Cache Warm…** lists the sessions that can still be kept warm. While anything is kept warm, a status bar item such as "2 kept warm, $0.06" lists each session with its end time and spend, so you can stop one or **Stop all**; **SessionsAI: Stop Keeping Sessions Warm** opens the same list. The new `claudeSessions.keepWarm.defaultDuration` setting (1 hour unless you change it) picks the duration the menu opens on, so Enter starts it. (#139)
- **Keep-warm across several windows.** When two VS Code windows keep the same session warm, only one refreshes it at a time. If a refresh fails, or the window doing the refreshing stops or closes, the other one carries on while there is still time. Meanwhile its tile shows **Waiting on another window…** or **Refresh failed, watching for another window…**. (#127, #132, #133, #135, #137)
- **Check your plan usage now.** The **Plan usage** line in a transcript has a **Check now** button. It reads your 5-hour and weekly limits fresh from Claude Code in a second or so, without starting a chat or opening a session. Nothing checks by itself. Before any figures have been read, the line shows just **Plan usage** and **Check now**. (#129)
- **Show Terminal on the Remote Control notice.** When Remote Control can't start because the session is open in a terminal, the tab's notice has a **Show Terminal** button that takes you to that terminal. If the terminal has closed since, the notice says so instead. (#141)

### Changed
- **Remote Control says it is turning on.** Type `/rc` while an ended chat is still finishing its reply and the box empties at once, and the line under the bar says **Turning on Remote Control…** until it comes on. You can type your next message meanwhile, and a second `/rc` in that time is simply ignored. (#134, #138)
- **One message when a terminal has the session.** `/rc` or the **Remote Control** button with the session open in a terminal shows the tab's notice only, without a warning pop-up saying the same thing. (#134)
- **The Prompt cache countdown is timed from when the last request was sent**, not from when its reply started arriving, so the expiry shown, and keep-warm's refreshes, err early rather than late. A request's cost now counts on the day it was sent. (#124)
- **The notice shown when Claude Code doesn't take the chosen mode names modes as the picker does**, such as "Ask me" and "Auto". (#126)

### Fixed
- **`/rc` that can't run stays in the message box.** While a message waits for an ended chat, or with the session open in a terminal, `/rc` used to empty the box and do nothing. Now it stays there and the tab says why. Pressing **End chat** or closing the tab while Remote Control was turning on no longer shows it as on for a moment. (#126)
- **Sidebar arrow keys.** ArrowDown no longer stops on a project's header after that group was opened and closed again with a click, and a card reached with ArrowUp is no longer partly hidden under its group's sticky header. (#142, #131)
- **Clicks land after moving with the keyboard.** The sidebar's arrow keys, the transcript's find (F3) and its jump to a prompt no longer shift the box VS Code draws the view in, which now and then made the next click miss. (#125)
- **A transcript you open takes the keyboard more reliably**, even when it is slow to load, and leaves it alone if you click in the sidebar, switch terminal or leave the window while it loads. (#146)
- **The transcript's compact stats move into the top bar just as the title goes under it**, at any zoom. They used to move in late. An edit to `claudeSessions.transcriptZoom` made just after zooming with the mouse wheel is no longer undone by the zoom. (#123)
- **Stopping a Copilot CLI turn.** After **Stop**, a message Copilot had already taken no longer comes back to the box, and the stopped turn's late output no longer affects the next turn. A failed turn's error no longer goes missing from its notice, and **Stop** works again after a turn that failed to start. (#122, #130)

## [0.4.12](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.12) - 2026-11-28

### Added
- **Remote Control for Chat here.** The Chat here bar on a Claude Code transcript has a **Remote Control** button, so you can carry on the chat from claude.ai or the Claude app. Press it, or type `/rc` or `/remote-control` in the message box, and a line under the bar shows the session's link with **Copy link** and **Turn off**. No message is needed first: if no chat is running, it starts one. Anyone with the link can send messages in the chat and answer its permission requests. A request answered on the other side closes its card, marked **Answered through Remote Control**. It goes off with **Turn off**, `/rc off`, **End chat**, closing the tab, or Claude Code exiting. (#113)
- **Plan usage in the transcript.** Under the usage tiles, **Plan usage** shows how much of your plan's 5-hour and weekly limits you've used, each with a bar coloured like Claude Code's status line (green, yellow from 50%, red from 80%) and when it resets. The top bar shows the 5-hour figure too. The figures come from Claude Code while you use **Chat here** and update after each reply; without a chat running, every Claude Code transcript shows the last figures read and how long ago that was. (#117)
- **Zoom a transcript without zooming VS Code.** Ctrl+scroll (Cmd+scroll on macOS), or a trackpad pinch, makes a transcript tab bigger or smaller, from 70% to 200%, and Ctrl+0 (Cmd+0) resets it. **SessionsAI: Zoom In Transcript**, **Zoom Out Transcript** and **Reset Transcript Zoom** do the same from the command palette. Every transcript tab uses one level, kept in the new `claudeSessions.transcriptZoom` setting. (#112)
- **What each subagent is doing, in Session details.** Each row under Subagents shows how many tool calls the subagent made and the tokens it used. While it runs, the row also shows its current step, such as `Bash: npm test` or `Thinking…`, and the same step appears beside it in the notice above the message box. When it finishes, the step goes and the totals stay. (#115)
- **Open a running subagent from the notice.** Each subagent listed in the **Still running in this chat** or **Live in a terminal** notice has an **Open run** button, so you can open its run after the place where Claude started it has scrolled far up. (#109)
- **Choose the mode Chat here starts in.** The new `claudeSessions.chatPermissionMode` setting picks the permission mode a Claude Code chat starts in: `ask` (Ask me, the default), `acceptEdits`, `plan`, `auto` or `deny` (Decline prompts). A mode picked in the tab still applies to that tab only. If Claude Code doesn't take the mode, for example Auto where your version or account doesn't offer it, the chat says so and the picker shows the mode it runs in. (#114)

### Changed
- **The Prompt cache tile says how long ago the last request was**, beside the time the cache has left, as Claude Code's status line does. (#117)

## [0.4.11](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.11) - 2026-11-27

### Added
- **Chat here: talk to a Claude Code session in its transcript.** The message box on a Claude Code transcript now starts on **Chat here**. Your message shows at once, Claude's reply streams in below the transcript, and the tab stays open, so you can keep reading and talking in one place. Further messages go to the same chat, and one typed while Claude is working waits until the turn ends. **Stop** interrupts the running turn without ending the chat. **End chat**, or closing the tab, ends the chat once the reply in progress has finished and been saved. A message you send while that reply finishes shows with a **waits for the previous reply to finish** pill and starts a new chat afterwards. (#74, #77)
- **Answer Claude's permission requests in the chat.** The bar above the message box picks the permission mode: **Ask me** (the default), Accept edits, Plan, Auto or **Decline prompts**. A tool call that needs approval shows a card naming the tool and what it would do (the command, or the file with a preview of its content or diff), with **Allow** and **Deny**. In Plan mode the plan comes as a card with **Approve plan** and **Keep planning**. (#76)
- **Allow for this session.** When Claude Code offers a standing permission for a request, its card also has **Allow for this session**. It lets the call run and grants what the card lists, so you aren't asked again, until you close the tab, press **End chat** or change the permission mode. Nothing is written to your settings files. After you approve a plan or a grant switches to Accept edits, the mode picker shows the mode Claude Code is now in. (#97)
- **Chat here for GitHub Copilot CLI sessions.** A Copilot CLI transcript's message box starts on **Chat here** too. Each message continues the same session and the reply streams into the tab. The bar picks what Copilot may do: **Read only** (the default), **Allow edits** or **Allow all tools**. A tool call the mode doesn't allow is declined, with a note naming the mode that would let it run. **Stop** ends the running turn and any command it started, and a message Copilot hadn't picked up yet goes back to the message box. (#90, #99, #101)
- **Open transcripts keep up with their session.** When a session's log grows, for example while you talk to Claude in a terminal, new messages and tool results appear in its open tab without moving your scroll position, losing a half-typed message or collapsing what you expanded. At the bottom, the tab follows along; scrolled up, the jump-to-latest button gets a dot and reads "New messages below". A subagent's **Open run** tab updates the same way. (#71)
- **A warning before opening a session that is live elsewhere.** A Claude Code session open in another Claude Code process right now, such as a terminal, gets a **Live in a terminal · idle** or **· working** tag on its sidebar card, and its transcript shows a notice listing the subagents and background shells still running in it. Resume, **Open in Claude Code Chat**, **Chat here** and sending to the CLI ask first, because a second process would fork the session's log; choose the button ending in **Anyway** to go ahead. (#82, #84)

### Changed
- **The `claudeSessions.copilotCommand` setting** now says it is used for Chat here as well as for resuming in a terminal. (#95)

### Fixed
- **Replies stay under the prompt they answer when two processes share a session.** If two Claude Code processes write to one session at once, a reply is no longer folded into the answer to a later prompt. A reply logged after the other branch went on is marked **other branch**, and the "No response requested." placeholder that closed that turn is hidden once the real answer arrives. (#73, #75)
- **A transcript opened into an empty editor area has the keyboard.** F3, Shift+F3 and Escape work in it straight away, without clicking into the page first. (#102)
- **Session ids with shell characters are refused.** A Claude Code or Copilot CLI session whose id contains characters a shell would act on is no longer typed into a terminal. Resume, Copy Resume Command and sending to the CLI (and Chat here, for Copilot CLI) refuse it and say why. Real session ids are not affected. (#96, #100)

## [0.4.10](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.10) - 2026-11-25

### Added
- **Messages you sent while Claude was still working.** A message typed while Claude was mid-turn now shows in the transcript where Claude read it, marked **sent mid-turn**. It counts toward the prompt count on the session's sidebar card, can be the card's latest prompt, and sidebar search finds it. It has no cost of its own: its cost stays with the prompt Claude was answering. (#62)

### Fixed
- **Messages from other sessions that arrived mid-turn now show.** In agent-team sessions, a message from another session that reached Claude while it was working shows as a "session message" card where Claude read it, counts toward the message count on the session's sidebar card, and is found by sidebar search. A message logged twice shows once. A session whose only such messages arrived mid-turn now gets the "Name — topic" title too. (#64)
- **Cost and token totals count only the session's own subagents.** A subagent log saved in a session's folder but belonging to another session no longer adds to that session's cost, requests and tokens. It counts for the session it answered, matching what the transcript already showed. (#60)
- **Each subagent reply shows once.** A reply logged twice in different forms now appears as a single entry, and a message that only mentions a subagent reply no longer shows up as a stray "Subagent" block. (#67)

## [0.4.9](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.9) - 2026-11-25

### Added
- **Start a new Claude Code session from SessionsAI.** Run **New Claude Code Session…** from the command palette, or click **+** at the top of the sidebar. Pick the folder (a workspace folder, or **Choose a folder…** for any other), then the model, effort and agent, and `claude` opens in a terminal in that folder with your choices as `--model`, `--effort` and `--agent`. Leave a step on its default and that option is left out; cancel any step and nothing opens. (#56)

## [0.4.8](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.8) - 2026-11-24

### Added
- **The agent a session ran as.** A session started with `claude --agent <name>` shows that agent as an orange chip on its sidebar card, in its transcript header and on its Overview session row. Sidebar search finds sessions by agent name. (#50)
- **Subagents in the transcript.** When Claude hands work to a subagent, the transcript shows it as its own speaker: an indented green block with the prompt Claude gave it and its reply, placed where the run happened, so the transcript reads Claude, subagent, Claude. Named agents show their name and a "subagent" pill; built-in one-off agents read "Subagent". Long prompts and replies start collapsed. Sidebar search and the transcript's find bar match text in subagent replies. Cost and token totals are unchanged. (#51)
- **Background subagent replies where they arrived.** A subagent started in the background shows twice: where Claude started it, with a "background" pill and its prompt, and again where its reply reached Claude, as a "Reply: …" entry with a "reply" pill. You can see what Claude did while it waited and what it did with the reply. (#52)
- **Open a subagent's full run.** Click **Open run** on a subagent block, or a row under **Subagents** in the **Session details** panel, to read everything that subagent did: its tool calls, the commands it ran, its messages and any follow-ups Claude sent it. The run opens read-only in the transcript tab, with the agent's name and description in the header and **Back to session** to return. Runs whose log is no longer on disk have no button. (#55)

### Fixed
- **Renamed sessions show their title exactly as you typed it.** A renamed session's name no longer shows up as an agent chip, and its title no longer gets the topic added after a dash. Agent-team sessions, which share one name and receive messages from other sessions, still show "Name — topic" so you can tell them apart. (#50, #53)

## [0.4.7](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.7) - 2026-11-24

### Added
- **Start a continued session as a Claude Code agent.** When a new session goes to the Claude Code CLI (**Continue in New Session with Tool or Model…**, the ⌄ next to **Continue in new session** in a transcript, or **Send with a model and effort…** in the menu next to a transcript's Send button), a last step asks which agent it starts as. It lists the agents in the session folder's `.claude/agents/` and in `~/.claude/agents/` (or `CLAUDE_CONFIG_DIR`), with **Default (no agent)** first and **Enter an agent name…** for one that isn't listed. The choice is passed as `claude --agent <name>`. Resuming a session doesn't ask, because Claude Code ignores `--agent` with `--resume`. (#48)

### Changed
- **Step numbers in the continue pickers** count only the steps after the tool choice, so they stay right whichever tool you pick. **Send with a model and effort…** no longer starts at (2/3). (#48)

## [0.4.6](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.6) - 2026-11-22

### Added
- **Changelog.** The Marketplace listing has a Changelog tab covering every release since 0.2.1. (#43)

### Changed
- **The GitHub repository is now [rellik92j/sessionsai](https://github.com/rellik92j/sessionsai)**, renamed from `claude-sessions-vscode`. The listing's Repository link points at the new name, and old links redirect. (#44)
- **New screenshots** in the README and on the Marketplace listing, made from sample sessions. They show the Session details panel, replying from the transcript, choosing a tool for Continue in New Session, and the Current week and month ranges. (#46)

## [0.4.5](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.5) - 2026-11-20

### Added
- **Reply from the transcript.** Every transcript now ends with a message box. Type your next message and press Enter, and it is sent to the session. The transcript tab then closes, as it does after Resume. A line under the box says what Send will do. (#42)
- **Smart routing of your message.** By default the message goes to the same session. It switches to a new session with a handoff when the context is 80% full or when the prompt cache has expired on more than 100k tokens. The menu next to Send lets you choose the session, the tool, and the model and effort for the CLIs. Your tool choice is remembered for each kind of session. (#42)
- **Delivery by tool.** Claude Code CLI resumes the session with your message. Copilot CLI resumes with it through `-i`. VS Code Chat opens a new agent-mode chat and sends it at once. The Claude Code extension only fills its input box, because it can't submit. A session already running in a SessionsAI terminal gets the message on the clipboard. (#42)
- **`claudeSessions.transcriptLineWidth` setting.** Caps how wide transcript prose runs: `full` (the default, as before), `comfortable` or `narrow`. (#41)
- **Search filter help.** A `?` button in the sidebar search box lists the filters. Clicking one adds it to the query. (#41)

### Changed
- **Calmer sidebar.** Sessions are flat rows with hairline separators and use VS Code's own list hover and focus colors. Live sessions keep a tint and a green edge. (#41)
- **Transcripts fit narrow tabs.** The Session details panel docks from 900px wide and closes when a tab narrows below that, instead of covering the conversation in split editors. Top-bar buttons drop their labels as the bar narrows, starting with the secondary ones. (#41)
- **Quieter transcripts.** Only messages that are new since the session last reloaded animate. Labels use sentence case, and the "New" file tag has a tooltip that explains it. (#41)

## [0.4.4](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.4) - 2026-11-20

### Added
- **Rename sessions.** Right-click a Claude Code session, use the pencil in its transcript, or use the Command Palette. The name is written the way `/rename` writes it, so it also shows in Claude Code and its extension. You get a warning for a session that was active in the last three minutes, because a running Claude Code may write its own name back. This is the only time the extension writes to session logs. (#40)
- **Session details panel.** A panel beside a transcript that you can toggle, open by default in wide windows. It shows:
  - files changed, commits (click one for `git show`) and pull requests
  - the session's to-do list, skills, slash commands, subagents and MCP servers
  - web lookups, files read and tools that failed
  - every prompt, so you can jump to it (#40)
- **Compare changed files.** Hover a changed file to diff it against the last commit before the session, see only the session's own edits, or find other sessions that changed it. (#40)
- **Cost and time per prompt.** Each prompt shows the cost of its reply at API prices and how long the reply took. The panel's prompt list adds a cost bar. (#40)
- **Search filters.** `file:`, `skill:` and `has:commits|pr|edits` for Claude Code sessions. Put `-` in front of any of them to exclude matches. Skills in the panel link to these searches. (#40)

## [0.4.3](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.3) - 2026-11-17

### Added
- **Current week and Current month ranges.** The overview's time range offers these next to the last 7, 30 or 90 days and all time. The week starts on Monday, so on a Sunday it also covers the six days before. The month starts on the 1st. (#38)
- **Claude Fable 5.2 and Claude Mythos 5.2 prices.** Both cost $8 / $40 per million input / output tokens, with cache reads at $0.20 and fast mode at double. Their usage previously showed no cost. (#37)

### Changed
- The overview's range buttons wrap onto a second line in a narrow editor tab instead of running off the edge. (#38)

## [0.4.2](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.2) - 2026-11-14

### Added
- **Continue in Claude Code Chat.** If the Claude Code extension is installed, the tool picker in **Continue in New Session with Tool or Model…** lists **Claude Code Chat** after Claude Code CLI. It opens a new Claude Code tab with the handoff typed into the input box but not sent, so you can review it first. Without the extension the picker is unchanged. (#35)

### Changed
- **Sonnet 4.5 pricing.** The separate rate for Sonnet 4.5 prompts over 200K tokens was removed to match the synced price list, so those prompts are costed at the standard rate. (#34)
- The README's Install section says that the Claude Code extension enables Open in Claude Code Chat and the new Continue target. (#36)

## [0.4.1](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.1) - 2026-10-07

### Added
- **Transcripts close when you resume from them.** In a transcript tab, Resume, Continue in New Session (with or without picking a model) and Open in Claude Code now close the tab once the session or its continuation has opened. (#32)
- **`claudeSessions.closeTranscriptOnResume` setting.** On by default. Turn it off to keep transcripts open. Resuming from the sidebar or the quick pick never closes an open transcript. (#32)

### Fixed
- **Cancelling keeps the transcript.** The transcript stays open if you cancel the model picker, dismiss a warning, or the session can't be opened here, for example a VS Code chat that belongs to another window. (#32)

## [0.4.0](https://github.com/rellik92j/sessionsai/releases/tag/v0.4.0) - 2026-10-07

### Added
- **New icon** for the Marketplace listing. (#31)

### Changed
- **Claude Sessions is now SessionsAI, on the VS Code Marketplace.** Install it by searching for SessionsAI in the Extensions view or with `code --install-extension rellik92j.sessionsai`. VS Code now updates it automatically. (#31)
- **New extension ID.** The ID changed from `local.claude-sessions` to `rellik92j.sessionsai`. VS Code treats the new ID as a different extension, so if you installed an earlier `.vsix`, uninstall Claude Sessions first. Command, view and setting IDs still start with `claudeSessions.`, so your settings and keybindings carry over. (#31)
- **New name in the UI.** The Activity Bar title, Command Palette category, settings section and overview tab say SessionsAI. "Search Claude Sessions for This File" is now "Search Sessions for This File". (#31)

## [0.3.2](https://github.com/rellik92j/sessionsai/releases/tag/v0.3.2) - 2026-10-07

### Added
- **Claude Haiku 5.5 prices.** Its sessions used to show no cost. Prompts up to 100K tokens cost $0.10 / $0.50 per million input / output tokens, and longer prompts cost 5x. Cache reads and writes count toward the 100K. (#24)
- **Claude Mythos Preview prices, and Sonnet 4.5 prompts over 200K tokens at their higher rate.** (#25)

### Fixed
- **Sonnet 5.5 cache reads** cost $0.10 per million tokens. They were shown at twice that. (#24)

### Internal
- Model prices moved from a hard-coded table in `src/usage.ts` to `src/prices.json`. (#25)
- A weekly GitHub workflow (`scripts/sync-prices.mjs`) syncs prices from LiteLLM's price list, runs `npm test`, and opens a `sync-model-prices` PR for review. (#25, #27, #29)

## [0.3.1](https://github.com/rellik92j/sessionsai/releases/tag/v0.3.1) - 2026-10-06

### Added
- **Continue in New Session finds your handoff notes.** If you asked the earlier session to write a handoff, for example "save a handoff.md" or a handoff skill, the new session's prompt opens with a "Handoff notes from that session" section. It lists every place the notes were written, marks the latest, and tells the new session to read them first. Notes are found whether they were saved with edit tools or shell commands, or published as an Artifact or doc (Claude Code sessions only). (#20)
- **Search Claude Sessions for This File.** Right-click a file in the Explorer or an editor tab, or use the Command Palette, to search the sidebar for that file's name. (#22)

### Changed
- **Search covers files Claude touched.** Claude Code session search now includes the paths of files that its tools read or edited, so it finds sessions that touched a file without naming it. (#22)
- The README covers Copilot CLI and VS Code Chat. (#19, #23)

## [0.3.0](https://github.com/rellik92j/sessionsai/releases/tag/v0.3.0) - 2026-10-06

### Added
- **Copilot CLI and VS Code Chat sessions.** GitHub Copilot CLI sessions and VS Code Chat conversations are listed next to Claude Code sessions. Each card has a badge naming its tool, and you can search all of them and read any of them as a transcript. (#18)
- **Source chips.** All · Claude · Copilot CLI · VS Code Chat, each with a count. Click a chip to show only that tool, then click others to add them. In search, `source:copilot` and `-source:chat` filter by tool. (#18)
- **Resume for each tool.** For Copilot CLI, Resume runs `copilot --resume`. For VS Code Chat, **Open in Chat** opens the conversation. If the chat belongs to another folder, it offers to open that folder in a new window. (#18)
- **Continue in New Session for every tool.** A Copilot CLI session continues in Copilot CLI, and a VS Code chat continues in a new agent-mode chat with the handoff in the input box. **Continue in New Session with Tool or Model…** moves work between Claude Code, Copilot CLI and VS Code Chat. (#18)
- **Overview source chips.** Cost is labelled "Claude only", because the other tools' logs record no token usage. (#18)
- **New settings:** `claudeSessions.sources`, `copilotDir`, `vscodeUserDir` and `copilotCommand`. (#18)
- Sessions with no known folder are grouped under "No folder". (#18)

## [0.2.9](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.9) - 2026-10-06

### Changed
- **Sharper handoff in Continue in New Session.** The handoff carries Claude's whole final reply, and only very long replies are cut, from the end. If your last request was short, like "yes, ship it", the request before it comes along too. (#16)
- **Skills and connectors in the handoff.** The handoff lists the skills the session used and the connectors and MCP servers whose tools it called. A skill you typed as `/name` counts, and the command becomes your last request. (#16, #17)

### Fixed
- **Less noise in the handoff.** Scratch files and saved tool output no longer show up as "… outside the project". Memory, plan and skill files under `~/.claude` are named. (#16)
- Continuing a continued session no longer names it "Continued: Continued: …". (#16)

## [0.2.8](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.8) - 2026-10-05

### Added
- **Colored overview bars.** **Color by** splits each day's bar by Model or Project, or choose Total for plain bars. There is a legend and a breakdown for each day on hover. Each model and project keeps its color when you change the range. (#15)

### Changed
- **The overview opens on your workspace.** It starts with the projects in the folders you have open. The **Projects** menu switches to All projects or lets you tick specific ones. With no folder open it shows everything. (#15)
- **Recent sessions first.** The overview's session list starts with the most recently active sessions and can switch to the most expensive. (#15)

## [0.2.7](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.7) - 2026-10-05

### Added
- **Overview page.** A dashboard button at the top of the sidebar, or **Claude Sessions: Open Overview**, opens a summary in an editor tab with:
  - total cost at Claude API prices, sessions, prompts, projects and active days
  - cost per day
  - each project's and model's share of the cost
  - the most expensive sessions, which open their transcript when clicked (#13)
- **Time range.** Switch between the last 7, 30 or 90 days and all time. Cost is counted on the day each request was made, so a session that runs over several days is split across them. (#13)
- **Project filter.** Narrow the overview to one or more projects from the **Projects** menu, or click a project's name in the table. The overview also follows the sidebar's Workspace filter. (#13)

### Changed
- The README explains the usage stats and has new screenshots. (#11)

### Fixed
- The usage stats strip that stays under the top bar has a solid background, so conversation text no longer shows through it. (#12)

## [0.2.6](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.6) - 2026-10-05

### Added
- **Usage stats in transcripts.** Each transcript shows how full the context window was at the last request, and whether the prompt cache is still warm, with a countdown. It also shows token counts and the cost at Claude API prices, subagents included. **Cost breakdown** shows the cost of each token type. On a Pro or Max plan, the cost is what the session would have cost through the API. (#9)
- **Sticky stats.** Once you scroll past the header, a one-line version of the stats stays in the top bar. Click it to return to the top. (#9)
- **Card badges.** Cards show the cost, the context once it is 50% full, and a countdown while the prompt cache is warm. (#9)
- **Continue in New Session with Model…** Pick the model and effort level for the new session instead of your Claude Code defaults. It is in a card's right-click menu, and on the arrow next to Continue in New Session in a transcript. (#9)

## [0.2.5](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.5) - 2026-10-05

### Changed
- **New README for first-time users.** It explains what the extension does, with screenshots, install steps, and sections on privacy, keyboard shortcuts and settings. The extension itself is unchanged. (#7)

## [0.2.4](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.4) - 2026-10-05

### Added
- **Continue in New Session.** Starts a new Claude Code CLI session in the old session's project folder, from a session card (button or right-click menu) or from the transcript's top bar. Its first message is a handoff with:
  - your last request and Claude's last reply
  - the files edited and read, and any open to-dos
  - the current `git status` and the old transcript's path

  Claude is asked to summarize where things stand and to wait for your instruction before changing anything. The new session is named "Continued: <title>", so it is easy to find in `/resume`. (#5)

## [0.2.3](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.3) - 2026-10-05

### Added
- **Transcript preview tab.** Clicking a session opens its transcript in one shared preview tab, and the next transcript you click replaces it, like VS Code's preview editors. To keep a transcript open, double-click the session, press **Keep open** in the transcript's top bar, or choose *Open Transcript in New Tab* from the right-click menu. If a session already has its own tab, that tab is focused. (#3)
- **`claudeSessions.reuseTranscriptTab` setting.** On by default. Turn it off to get one tab per transcript, as before. (#3)

## [0.2.2](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.2) - 2026-10-05

### Added
- **Transcript search.** The sidebar search and *Search Sessions…* now match your prompts and Claude's replies, but not tool output. Sessions found this way show the matching passage. (#1)
- **Search operators.** Use `"exact phrase"` to match a phrase, `-word` or `-"phrase"` to exclude, and `a OR b` to match either. (#1)
- **Open at the match.** A transcript opened from a search highlights the words, starts at the first match, and shows a bar to step through matches: F3 for the next, Shift+F3 for the previous, Esc to clear. (#1)

### Fixed
- Search matches inside the colored agent, project and PR chips are readable again. (#1)
- The packaged extension no longer includes the repository's `.claude/` folder. (#2)

## [0.2.1](https://github.com/rellik92j/sessionsai/releases/tag/v0.2.1) - 2026-10-04

The first release, as Claude Sessions.

### Added
- **Sessions sidebar.** A card for every Claude Code session, read from `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`). Each card shows the title, latest prompt, time, branch, prompt count, and agent and PR badges, and a pulsing dot marks recently active sessions. Nothing is uploaded.
- **Search, grouping and filtering.** An instant search box (press `/`), grouping by project or by date, and a Workspace filter.
- **Card actions and keyboard.** Hover actions to resume, open in Claude Code chat, read the transcript or copy the ID. A right-click menu to copy the resume command, open the raw JSONL or the PR, or open the project folder. Arrow keys to move, Enter to read and Ctrl+Enter to resume.
- **Transcript view.** A chat-style layout with markdown, tables and syntax-highlighted code. Tool calls expand to show their input and output, with diffs for edits. Also day separators, a switch to hide tool calls, and a jump-to-latest button.
- **Resume in a Claude Code terminal** (`claude --resume <id>`), in an editor tab or the panel.
- **Open in Claude Code Chat**, styling that follows your theme, and automatic refresh when session logs change.
- **Settings:** `projectsDir`, `groupBy`, `currentWorkspaceOnly`, `hideEmptySessions`, `claudeCommand`, `terminalLocation` and `showThinking`, all under `claudeSessions.`.
