# Chat here

![Chat here in a transcript tab: Claude asks to run a command, and the card offers Allow, Deny and Deny with note](../images/chat-here.png)

For a Claude Code session, the message box at the bottom of the transcript starts on **Chat here**: you talk to the session in its transcript tab, which stays open. Claude Code runs in the background (`claude -p --resume`, no terminal), your message shows at once, and the reply streams in below the transcript until the session log records it. Further messages go to the same Claude Code process.

To send somewhere else instead (a terminal, another tool or a new session), use the ⌃ next to **Send**. See [Reply from the transcript](continuing-sessions.md#reply-from-the-transcript).

A GitHub Copilot CLI session has Chat here too, with some differences. See [Chat with a Copilot CLI session](#chat-with-a-copilot-cli-session).

## What it needs

Chat here needs the `claude` executable itself: `claude.exe` on Windows, from the PATH or `~/.local/bin`, or `claudeSessions.claudeCommand` set to its path. An npm `.cmd` shim is not run.

Two Claude Code processes on one session fork its log, so:

- Chat here refuses while the session is open in one of SessionsAI's terminals, and asks first when something else wrote its log in the last few seconds. **Chat Anyway** goes ahead; **Don't Chat**, the first button, and Cancel start nothing, and your message stays in the box.
- **Resume** (or sending to the CLI, or **Open in Claude Code Chat**) asks to end the chat first: **End Chat and Resume** goes ahead, and **Keep Chatting**, the first button, and Cancel leave the chat as it is. While Claude is still replying in the chat, it offers **Keep Chatting**, to **wait for the reply** (a notification shows the wait, which you can cancel; the session opens once the reply is in) or to **stop it now**.

## Queued messages and Send now

A message typed while Claude is working is queued and sent when the turn ends. Each queued message has two buttons next to its **queued** pill:

- **Edit** takes it out of the queue and puts it back in the message box, with its images, so you can change it and send it again.
- **Remove** drops it.

Either way the running turn carries on and the other queued messages keep their places.

A message stays in the box until the chat has taken it, which is usually at once. If you press Enter on a new message before then, it shows as **queued** and goes right after, with the text, images and editor context it had when you pressed Enter. It runs in the permission mode the picker shows when it goes, so a mode you pick while it waits applies to it too. Until then it has the same **Edit** and **Remove**, and **Stop** and **End chat** put it back in the box. Text you type in that moment without pressing Enter stays in the box. If the message before isn't taken after all, it and what you queued behind it come back to the box, ahead of what you've typed since. If you had taken the editor context chip off any of them, it stays off. If something lands in the box in that moment (a message taken back unsent, or **Quote in reply**), the message on its way leaves the box at once, so pressing Enter again never sends it twice. If it isn't taken after all, it comes back beside what landed.

Unlike Claude Code in the terminal, where a message typed mid-turn reaches Claude once the running tool calls finish, a queued message here waits for the whole turn to end, so you can still change it.

If you'd rather Claude see it sooner, press **Send now** (the paper-plane button) on that message while Claude is working. It goes to Claude Code at once:

- If a tool call is running, Claude reads the message when that tool finishes, inside the same turn, and one reply answers both.
- If Claude is only writing text, the message runs as its own turn as soon as the reply ends, ahead of the other queued messages. If you send several this way, Claude Code runs them together as one turn, except skills and commands, which each run on their own.

A sent message shows **sent, reaches Claude after the running tool** and has no Edit or Remove any more, because Claude Code can't give it back. **Stop** doesn't bring it back either: the running turn stops and the sent message runs next. Once Claude has read it, the transcript shows it once, marked **sent mid-turn** when it joined the running turn. Send now is for Claude Code sessions only.

### Subagents and background agents

While Claude waits for a subagent it started, the turn is still running, however long the subagent takes: **Stop** shows, and a message you type is queued as usual. When the subagent reports back, Claude carries on in the same turn, and your queued messages keep their **queued** pill until the turn really ends.

An agent Claude started in the background can report back after the turn has ended. Claude Code then starts a turn of its own to read the report. The tab shows that turn running too, with **Stop**, and a message you type meanwhile is queued behind it rather than sent into it.

If background agents hadn't finished when Claude Code last closed, a line above your next message [names them](transcripts.md#subagents).

### Messaging a background agent while it works

You can send a message to an agent Claude started in the background while it's still running. Click **Open run** on the agent (in the transcript, under Subagents in **Session details**, or in the notice above the message box) and type in the message box at the bottom of the run's tab.

Claude Code has no way to deliver a message to a subagent directly, so the message goes through the main session: SessionsAI asks Claude there to pass it on to the agent word for word, and Claude does so with its SendMessage tool. This costs the main session a short turn, which you see in its chat like any other message, along with the SendMessage call. If the main session is busy, the message waits in its queue until the running turn ends. The agent reads the message at its next step and sees it as coming from the main session, not from you directly. The message then shows in the run, marked **passed on mid-run**, followed by the agent's reply.

The box can send only while all of these are true, and otherwise it's disabled and says why:

- The main session is running in Chat here in this window. A session open in a terminal, in the Claude Code chat or in another window can't pass a message on from here.
- No other process has the session open, even if you also chat with it here. An agent started from a terminal or another window runs there, and a message passed on from here would make Claude Code start a second copy of the agent, which would redo its work. Send it from where the session is open instead.
- The agent was started in the background. While a foreground subagent works, the main session is waiting on it and can't take a turn to pass anything on.
- The agent is still running. Once it has finished, there's nothing to send a message to.

A message for an agent that's still waiting in the main session's queue can be taken back before it's passed on: by **Stop** in the main session, by **Edit** or **Remove** on its queued message there, by ending the chat, or by Claude Code exiting. It never lands in the main session's message box. Instead, the run's tab says **Not sent** and why, and puts your text back in its own box so you can send it again. If the run's tab is closed by then, the message is dropped, and the SessionsAI Chat output says so. Messages you typed in the main session come back to its message box as usual.

### Stopping one subagent

**Stop** in the chat's status line stops the whole turn, along with any agents running in the background. To stop only one subagent and let Claude carry on, use the subagent's own **Stop**. It shows while the subagent is running, in four places:

- on its card in the transcript, after its model label. A subagent that another subagent started has its card in that subagent's run tab, with the same **Stop**;
- at the end of its row under Subagents in **Session details**;
- on its line in the notice above the message box, before **Open run**;
- beside **Send** in its own run's tab.

It works for a subagent Claude waits on and for one started in the background. SessionsAI asks first, naming the subagent, and stops nothing unless you click **Stop Subagent**. **Keep It Running**, the first button, does the same as Cancel. The subagent stops where it is, along with any subagents it started, and doesn't send a reply. A subagent Claude was waiting on ends Claude's wait, and Claude carries on with the rest of its turn. For one in the background, Claude Code starts a short turn of its own to tell Claude that it was stopped. Stopping can't be undone.

The button says **Stopping…** until Claude Code confirms the stop. The card then says **stopped**. If the subagent finished on its own first, a message says there was nothing to stop.

A subagent can be stopped only from the window where the session runs in Chat here. For a session open in a terminal, in the Claude Code chat or in another window, the card, row and notice have no Stop, even if you also chat with it here. The run's tab shows its Stop turned off, and hovering it says why. Once a subagent has finished, there's nothing to stop.

### Stopping a background shell

A command Claude started in the background, such as a watcher or a dev server, is listed in the notice above the message box while it runs. Its line ends with a **Stop** button that stops that command only. Claude's turn, other shells and subagents keep running.

SessionsAI asks first, naming the shell and the command it runs, and stops nothing unless you click **Stop Shell**. **Keep It Running**, the first button, does the same as Cancel. The button says **Stopping…** until Claude Code confirms the stop, and then the line leaves the notice. If the command finished on its own first, a message says there was nothing to stop. Stopping can't be undone.

Claude isn't interrupted to hear about it. If Claude is working, it learns the shell was stopped at its next step. If the chat is idle, it learns with your next message, so no reply comes right away.

As with a subagent, a shell can be stopped only from the window where the session runs in Chat here. The notice for a session open in a terminal or in another window has no Stop.

## Stop and End chat

A line above the message box says what the chat is doing, such as **Claude is working…** or **Ready** with what the last turn cost and how long it took. When the tab is too narrow for all of it, the line ends in an ellipsis; hover it to read the rest. Its buttons are on the right: **Stop** while a turn runs, then **Remote Control** (see [Remote Control](#remote-control)) and **End chat** (the ×), which show as icons. Hover one to see what it does.

**Stop** interrupts the running turn without ending the chat. If Claude Code is still starting, the turn is stopped as soon as it begins, and the line says **Stopping…** until then. A message you send meanwhile runs after it. To stop one subagent instead, see [Stopping one subagent](#stopping-one-subagent), and for one command running in the background, [Stopping a background shell](#stopping-a-background-shell). **End chat** closes the Claude Code process, as closing the tab does.

If Claude is still replying when you end the chat or close the tab, the reply is not cut off: it finishes and is saved to the session, and then the process exits. Messages still queued come back to the message box instead of being sent. Until then the tab shows the reply finishing, and **Stop** still interrupts it. If you closed the tab, opening the session's transcript again shows the same finishing reply, with **Stop**. A message you sent just before the process ended comes back to the message box too if Claude Code hadn't begun on it.

If Claude Code can't resume the session, because its log was deleted or moved while the tab was open, say, the tab shows Claude Code's reason, and your message and any queued behind it come back to the message box. If the log is gone for good, carry on in a new session.

A message you send meanwhile isn't lost or refused. It shows below the transcript with a **waits for the previous reply to finish** pill, the Send button reads **Queue**, and once the reply is saved and the old process has exited, the message starts a new chat. If that new chat can't start (the session is open in a terminal now, say), the message returns to the box. **Resume**, **Open in Claude Code Chat** or sending to the CLI also put waiting messages back in the box, so they don't take the session straight back.

Closing the tab sends nothing. Closing the window gives a running reply a moment to finish, then interrupts it.

## Rewind to an earlier prompt

To take the conversation back to before one of your prompts, as `/rewind` does in a terminal, hover the prompt and press the **Rewind** button (an undo arrow) at the left of its header row. It's on every prompt you typed in a Claude Code session that can chat here, also when no chat is running: pressing it then starts Claude Code for the rewind, after the same checks as a first message.

A dialog asks first. It quotes the prompt and offers:

- **Don't Rewind**: nothing changes, as with Cancel. It's always the first button, so a key you were still typing can't start a rewind.
- **Conversation and Code**: the conversation goes back to before the prompt, and the files Claude changed since then go back too. The dialog lists them, with how many lines change. A file Claude created since then is deleted. Changes made by shell commands (Bash) are not undone.
- **Conversation Only**: the conversation goes back, and the files stay as they are.
- **Code Only**: the files go back, and the conversation stays as it is. The transcript and the message box don't change, and the chat says how many files were restored.

When the conversation goes back, the prompt leaves the transcript, which shows a **Rewound** line where the cut turns were. Its text goes back in the message box to edit and send again, with any images it had attached. Claude no longer knows about the cut turns. They stay in the session's log file, and the session's cost still counts them, since they were paid for.

**Conversation and Code** and **Code Only** are only offered when the files can go back:

- If Claude changed no files since the prompt, the dialog says so.
- A prompt sent before SessionsAI turned file checkpoints on for Chat here, or in a terminal session that had them off, has no copy of the files to go back to. The dialog says why, and only **Conversation Only** is offered.
- With file checkpoints turned off for Claude Code itself (`CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING`, or a managed policy), the same.

A message you sent while Claude was working, which Claude read during that turn (marked **sent mid-turn**), has a Rewind button too. Claude Code keeps a copy of the files only for the prompt that starts a turn, not for the moment a message was read, so the two choices go back to different points:

- **Conversation Only**: the conversation goes back to just before Claude read the message, partway through that turn. What Claude did earlier in the turn stays.
- **Code Only**: the files go back to before the whole turn, not just to before the message. That undoes every file change Claude made since the prompt that started the turn, in later turns too. The dialog names that prompt and lists the files, and the conversation stays as it is.

**Conversation and Code** isn't offered there, because Claude would remember changes that are no longer in the files. To take back both when a typed prompt started the turn, use Rewind on that prompt. **Code Only** is left out, and the dialog says why, when no files changed since that prompt or it has no copy of the files, and when something other than a prompt started the turn: a background task finishing, a subagent's report or a message from another session.

Rewind is greyed out, and its tooltip says why, while:

- Claude is working. Press **Stop**, or wait for the turn to end.
- a card from a background subagent waits for your answer. Answer it first.
- messages are queued, or wait for an ended chat. Send or remove them first. A rewind never drops or reorders them.
- the session is open in a terminal (use `/rewind` there) or in another Claude Code process.
- another rewind is under way. Messages you send meanwhile stay in the box, and so does a message typed in a subagent's own view, whose box is greyed out until the rewind has finished.

Background subagents or shells that are still running don't stop a rewind. The dialog says what happens to each of them:

- **Agents started since the prompt** are stopped by Claude Code when the conversation goes back. They don't report back, and the notice above the message box no longer lists them. **Code Only** leaves them running.
- **Shells started since the prompt** (a watcher, a dev server) keep running. When one ends, its result reaches a Claude that no longer knows it started it. The dialog then also offers **Stop Them and Rewind**: it stops those shells, as each one's own **Stop** does, and then rewinds the conversation, and the files too when they can go back (**Conversation and Code** when it's offered, otherwise **Conversation Only**). If the rewind still can't go after the stops, the chat says so and the conversation and files stay as they were.
- **Agents and shells started before the prompt** keep running, and their results reach the rewound conversation. **Stop Them and Rewind** doesn't stop them. Use their own **Stop** if you want them gone.

Files a background task changes after a rewind are not put back by it. With Remote Control on, the claude.ai page may need a reload to show the rewind.

Typing `/rewind` in the message box doesn't rewind: Claude Code doesn't run it outside a terminal. It stays in the box, and the chat says to use the Rewind button on a prompt.

## Step out to a terminal and back

Some things are easier in the CLI's own terminal, such as a slash command Chat here doesn't run. To carry on there, open the ⌃ menu next to **Send** and pick **Continue in terminal**. It's there for Claude Code and GitHub Copilot CLI sessions. The chat ends and the session resumes in a terminal. A Claude Code session gets the model and effort you picked in the tab. A Copilot CLI session gets the model its model picker shows, or starts on Copilot CLI's own model setting when the picker is on Default; the effort level picked in the tab doesn't carry over. If a reply is still running, you're asked whether to wait for it or stop it first, and if Copilot has [something running in the background](#while-copilot-has-something-running-in-the-background), whether to stop that. The transcript tab stays open, and anything in the message box stays there, unsent.

A Copilot CLI session starts with the `claudeSessions.copilotCommand` setting, as **Resume** does. If Copilot CLI can't start, the session comes back to the tab with a note that names that setting.

The terminal opens where `claudeSessions.terminalLocation` says, and takes the keyboard. With `editor`, the default, it is an editor tab in the group beside the transcript, so going between the two is a tab click. With `panel`, it opens in the bottom panel like the other terminals. If you move the terminal somewhere else, such as into the bottom panel or another group, **Show Terminal** and **Back to chat here** still find it. When Claude Code exits there, its tab closes.

While the session is in the terminal, the tab says so and offers **Show Terminal** and **Back to chat here**. You can still type and change the pickers, but a message you send stays in the box until the session is back, so two processes never write to it at once. Remote Control (Claude Code only) is hidden meanwhile; turn it on in the terminal with `/remote-control`, or here once the session is back.

**Back to chat here** ends the CLI in the terminal and brings the session back to the tab:

- If Claude Code is idle there, it's sent `/exit`.
- If Claude Code is still working, you're asked whether to exit once the turn is done, or close the terminal now (the turn stops where it is).
- Copilot CLI is sent `/exit` straight away, because it doesn't record whether it is busy. If it was still replying and hasn't exited, the tab says so: let the reply finish or stop it in the terminal, then type `/exit` there yourself, or close the terminal.

The session comes back once that process has exited. The tab then picks Chat here and puts the cursor in the message box. Typing `/exit` in the terminal yourself, or closing the terminal, does the same. Your next message carries on the conversation, including what happened in the terminal. The pickers' Claude Code default entries are read again, so a setting changed in the terminal shows. A model or effort you picked in the tab stays picked.

If the CLI exits in the terminal straight away, or fails to start, the session comes back to the tab with a short note saying so.

## Permission modes and cards

The first button along the bottom of the message box picks the permission mode: **Ask me**, Accept edits, Plan, Auto, or **Decline prompts**.

The permission mode, the model and the effort are small buttons along the bottom of the message box, left of **Send**, each with an icon, the short name of what is picked, and ▾. In a narrower editor, such as one side of a split, they drop the ▾, and in a very narrow one they show only their icon, as **Send** does; hover a button to see what it is set to. Click one, or press Enter, Space or the down arrow on it, to open its list. Pick with the mouse, or move with the arrow keys and press Enter. Escape, Tab, or a click or move anywhere else closes the list without changing anything. The button shows the short name only. Notes such as **(Claude Code default)** and **(last used)**, and a model's full name, show in the open list and in the button's tooltip.

### Where the pickers start

When you open a session that has run before, the three buttons start on what it last used: the permission mode it was last in, the model its last reply came from, and the effort level that reply ran at, each marked **(last used)** in its list and tooltip. A session you last ran in Auto on Haiku at High opens on Auto, Haiku and High, and your next message carries on with them. Pick something else before you send and your pick wins; in the model list, **Default** goes back to the model Claude Code would start on by itself. The same happens when you come back to the tab after the session moved on elsewhere, in a terminal say, for anything you haven't picked.

What the session last used is left out when it is what Claude Code would use anyway (the button then shows that, marked **(Claude Code default)**), and when the session's log doesn't record it, so that button starts as described below. Also:

- A session last run in a mode Chat here doesn't offer, such as `bypassPermissions` or `dontAsk`, never starts in it. It starts in the usual mode, and the mode button's tooltip says so. After `dontAsk` that is Ask me at most if you had picked a mode in the session.
- The log names a model without saying whether it ran with the 1M context window. A session on an Opus, Sonnet or Fable model that went beyond 200K tokens of context starts on that model's 1M version. One that never did starts on the default model, so a 1M window it may have had is not dropped; pick the model yourself to carry on with it. One exception: if your settings' model is `opus` or `sonnet` and your Claude Code still runs that on the 5.5 model (see [Effort](#effort)), a session last on the 5.6 model of the same family that went beyond 200K starts on the 5.5 model instead, unless you put the full name, such as `claude-opus-5-6[1m]`, as `model` in your Claude Code settings.
- When managed settings set the effort level for the chat's model, the effort button starts on theirs, not on the level the session last ran at. You can still [pick another](#effort).

### When nothing is picked or recorded

Until you pick one, and when the session has no last mode to start on, a chat starts in the mode your own Claude Code settings give: `permissions.defaultMode` in your managed settings, the project's `.claude/settings.local.json` or `.claude/settings.json`, or your `~/.claude/settings.json`, whichever Claude Code puts first. The picker shows that mode, marked **(Claude Code default)** in its list and tooltip, and the tooltip says which file it came from. With no `defaultMode` anywhere, that is Ask me, Claude Code's built-in default, and the tooltip says no settings file sets one. A mode the picker has no entry for, such as `dontAsk` or `bypassPermissions`, shows under that name; you can't pick it here. Once the chat runs, the picker shows the mode Claude Code reports; if that is not the mode your settings files give (Auto where your Claude Code version or account does not offer it, say), the chat tells you, and the tooltip says Claude Code reports that mode instead of naming a file. Cards still ask you about anything the mode leaves to you.

To start every chat in one mode whatever your Claude Code settings say, for example Auto, pick it in **Permission Mode for New Chats…**, in the sidebar's `…` menu or the Command Palette. Its first choice, **Claude Code's settings**, goes back to the mode your Claude Code settings give, and shows which mode that is now and which file sets it. The mode in use is marked **current**. Your pick is saved as `claudeSessions.chatPermissionMode` in your user settings and applies to chats started afterwards; a chat already open keeps its mode. A session that has run before still starts in the mode it was last in (see [Where the pickers start](#where-the-pickers-start)), so the setting decides for new sessions and for sessions with no recorded mode. That setting's default used to be Ask me; pick **Ask me** to keep that. If Claude Code does not take a mode (Auto where your Claude Code version or account does not offer it, say), the chat tells you and the picker shows the mode Claude Code runs in.

Changing between Ask me and Decline prompts takes effect at once; changing to any other mode restarts Claude Code between turns. The mode button always shows the mode your next message runs in.

A mode you pick is kept until a chat has used it, or you close the tab. Once it has been used, the newest change counts, whoever made it. If Claude goes into Plan by itself, you approve a plan into Accept edits, or you change the mode in a terminal after the chat ended, the next chat starts in that mode, and so does a fork of the session. If it can't be told which change came last, the stricter mode is used. If your Claude Code settings change while the button shows the mode they give, the next message runs in the stricter of the old and the new one, and the button changes to it before the message goes out.

### Permission cards

In every mode but Decline prompts, a tool call that needs approval shows a card in the tab naming the tool and what it would do (the command, or the file with a preview of its content or diff), with **Allow** and **Deny**.

- **Allow** lets it run this once.
- **Deny** declines it, and Claude carries on without it.
- **Deny with note…** tells Claude why, or what to do instead: type in the box that opens and press Enter (or the box's **Deny**). Claude gets your note with the denial and can change course. Escape or **Cancel** closes the box without answering.

When several cards wait, they are answered in order: a later one can't be answered until you've answered the one above it.

A subagent working in the background can ask too. Its card stays when Claude's turn ends, and you can send messages while it waits. The subagent goes on once you answer.

A call you denied stays declined in the [transcript](transcripts.md#reading-a-session) once it is in the session log, with your note under it if you gave one.

### See and change a file edit before you allow it

A card for a file edit (Claude's Edit, MultiEdit or Write tools) has two more buttons, on the card waiting for your answer:

- **View diff** opens a diff beside the transcript: the file as it is now on the left (empty for a new file), and the file with Claude's change on the right. If the change can't apply as proposed, for example because the text it replaces is no longer in the file, the card says so.
- **Edit, then allow** opens the same diff with the right side editable. Change it as you like, then press **Allow with my edits** on the card. The edit runs with your text, saved or not, and Claude is told you changed it, though not how. If you leave the text as Claude proposed it, it runs as proposed. If you change it back to the file as it is, nothing runs: Claude is told you kept the file as it is, and the card says so. The call shows as declined, both while the reply runs and in the transcript.

Answering the card in any way closes its diffs. Closing a diff yourself answers nothing. Closing the editable one drops your edits, and the card offers **Edit, then allow** again.

Both diffs open in VS Code's text diff editor, even for a file type you have set to open in another editor, such as Markdown files in the preview. They show inline or side by side as your **Diff Editor: Render Side By Side** setting says.

### Allow for this session

When Claude Code offers a standing permission for the request, the card also has **Allow for this session**. It lets the call run and grants what the card lists (for example every call of a tool, or access to a folder) for as long as this chat runs, so you aren't asked again. The grant ends when you close the tab, press **End chat** or change the permission mode, and nothing is written to your settings files. A mode it switched to stays the session's last mode, though, so after **End chat** the next chat starts in it (see [Where the pickers start](#where-the-pickers-start)), without the grant's other permissions. If Claude Code exits by itself instead, the button goes back to the mode you were in before. If you have picked a mode in the session and used it, the button goes back in both cases.

### Always allow in settings.local.json

When Claude Code offers to remember a rule for the project (for a command such as `git tag`, say), the card also has **Always allow in settings.local.json** and shows the exact rule it would save, such as `Bash(git tag *)`. It lets the call run and has Claude Code save the rule to the project's `.claude/settings.local.json`, so neither this chat, later chats in that folder, nor Claude Code in the terminal asks for it again. To take it back, remove the rule from that file.

The file is meant for you alone and is normally kept out of git. If your project does not ignore it, it shows up in `git status`, so add `.claude/settings.local.json` to your `.gitignore` before you commit.

### Plans and questions

In Plan mode the plan itself comes as a card. As in Claude Code's terminal, you pick how Claude goes on once you approve it:

- **Approve and use Auto**: Claude starts on the plan in Auto, where Claude Code's own classifier decides what runs. Offered unless Claude Code has refused Auto in this chat (your version or account may not have it).
- **Approve and accept edits**: file edits in the session folder run without asking; anything else asks you.
- **Approve and ask me**: everything that needs approval asks you first.

The highlighted button is the mode the chat was in before you picked Plan, or Ask me when the chat started in Plan because your settings say so. The mode picker switches to the mode you approved into, and the card says which one it was. The switch happens in the running chat, without restarting it. The session is then last in the mode you approved into, so the next chat starts in that mode too, unless you pick another. If Claude Code doesn't take the mode, the picker shows the one it runs in and the chat says so.

**Keep planning** sends Claude back to planning, and **Keep planning with note…** tells it what to change in the plan.

Once you've answered, the plan card moves up into the conversation, where Claude made the plan, and keeps the plan readable there. It says **Plan approved**, with the mode Claude went on in when the session's log records it, or **Plan not approved** with the note you gave. Plans from earlier sessions, or from the terminal, show the same way when you open their transcript, and hiding tool calls leaves them in view.

When Claude asks you questions before it goes on (its AskUserQuestion tool, common when planning), they come as a card too, in every mode but Decline prompts: each question with its choices, check boxes where more than one may be picked, and **Other** with a box for your own answer. **Send answers** sends them once every question has one, and Claude carries on with them. On a card with one question, **Skip** answers nothing and Claude carries on without.

When Claude asks several questions at once, the card shows them one at a time, which leaves more of the conversation in view. It says which one you're on (**1 of 3**), and the arrows beside that go back and forth; your answers stay as you move.

- **Next** goes to the next question. The last one has **Send answers** instead, and names any question that still needs an answer.
- **Skip** skips only the question you're on. Claude is told which ones you skipped. To answer one after all, go back to it and pick or type an answer.
- Skipping the last question doesn't send the card: press **Send answers** when you're done. If you skipped every question, that button reads **Skip all**, and Claude carries on without any answers.

To see every question at once, one below the other, set `claudeSessions.chatQuestionLayout` to `stacked`. That card has one **Skip all** button, which answers none of them. A card that's already waiting changes with the setting and keeps your answers.

Once Claude has your answers, the card moves up into the conversation, where Claude asked, and shows each question with the answer you gave, so whatever Claude writes next, and its next question, follows below. Questions asked in earlier sessions, or in the terminal, show the same way when you open their transcript, with **Not answered** for a card that was skipped whole. A question you left without an answer says why, when Claude Code recorded it: **Skipped**, **Answered in chat**, **Dismissed**, or **No preference**, set apart from a choice you picked. If you typed a reply instead of picking, the card shows it under the questions. If you asked Claude for more questions, the card says **Asked for more questions**, with the answers you had given so far. If the card gave up while you were away, it says **No response after** how long it waited, with anything you had selected by then. When you answered in the terminal and the option you picked had a preview (a mockup or a code snippet Claude drew for it), the preview shows under your answer, and so do any notes you added. Hiding tool calls leaves them in view.

### Cards nobody can answer

A card still open is denied if you press **Stop**, end the chat or close the tab, and closed if Claude Code exits, so a turn never waits on a card nobody can answer.

A background subagent's card is also denied if you switch to another permission mode. It closes by itself if the subagent is stopped.

### Decline prompts

Decline prompts declines everything that needs approval without asking, with a note in the tab.

## Model

Next to the permission mode, in the message box, a button shows the model the chat runs on: the session's own model until you pick another (see [Where the pickers start](#where-the-pickers-start)), and once a chat runs, the one Claude Code reports. The button gives it a short, readable name, such as **Opus 5.6** for `claude-opus-5-6`, **Sonnet 4.6 (1M)** for its 1M-context version, or **Sonnet 4.5 (Thinking)** for a gateway's `anthropic/claude-sonnet-4.5:thinking`. Names from Amazon Bedrock and other providers read the same way, and a model that isn't Claude gets a readable form of its own name, such as **GPT 5 Codex** for `gpt-5-codex`. Hover the button, or open its list, for the full model name. If your Claude Code settings name a model (`model` in a settings file, or the `ANTHROPIC_MODEL` environment variable), Claude Code starts on that one, so before the chat runs the picker shows it, marked **(Claude Code default)** in its list and tooltip. If none does, Claude Code starts on your account's default model; the picker asks Claude Code which one that is and shows it the same way, with a tooltip saying it is your account's default. Until Claude Code has answered (or if it can't), the entry reads **Default (your account's default)**. Pick **Opus**, **Sonnet**, **Haiku** or **Fable** (each the latest of its family) to switch.

The change applies from your next message, without restarting Claude Code; picked while Claude is replying, it takes effect once that reply is done. Every chat the tab starts afterwards, after **End chat** say, runs on the model you picked too. If Claude Code can't switch (your account doesn't offer that model, for example), the chat says so and stays on the model it had.

The pick belongs to the tab: it doesn't change your Claude Code settings, and keeping a session's cache warm still uses the session's own model.

## Effort

Next to the model, pick the effort level Claude works at: **Default** (the level Claude Code would use by itself), **Low**, **Medium**, **High**, **Extra high** or **Max**, the same levels **New Claude Code Session…** offers (where Extra high is `xhigh`, Claude Code's own name for it). The picker starts on the level the session last ran at (see [Where the pickers start](#where-the-pickers-start)), else on **Default**. If your Claude Code settings give a level (`effortLevel` in a settings file, or the `CLAUDE_CODE_EFFORT_LEVEL` environment variable), Default shows it: the button reads **Low**, say, and its list and tooltip **Low (Claude Code default)**. In the list, the level the session's last reply ran at is marked **(last used)**.

A level your settings give for one model, under `modelSettings` (such as `"modelSettings": { "claude-opus-5-6": { "effortLevel": "high" } }`, which Claude Code's `/effort` saves), counts for that model, as Claude Code uses it: Default shows it while the chat runs on that model, and the tooltip names the entry. An entry under an alias such as `opus` counts for the model the alias stands for; once Claude has replied, that includes a newer model of its family than this version of SessionsAI knows. SessionsAI takes `opus` and `sonnet` as Opus 5.6 and Sonnet 5.6, as Claude Code 2.1.354 does. If yours still runs them on the 5.5 models (an older Claude Code, or an Enterprise plan whose admin hasn't turned the 5.6 models on), Default can show the wrong level or limit for them; to avoid that, use the model's full name both in the entry and as `model` in your Claude Code settings. Pick another model and Default shows that model's level, or the top-level `effortLevel` when no entry names it. A level you picked yourself stays as it is when you change the model, and so does the level a running chat started at because the session last ran at it; pick **Default** to go to the new model's level.

Claude Code gives the top-level `effortLevel` in your own `~/.claude/settings.json` only to older models (such as Claude Opus 4.6 or Claude Sonnet 4.5). Newer ones, such as Claude Opus 5.6, start at their own default effort unless a `modelSettings` entry names them. For those, the picker asks Claude Code which level it would use, and Default shows it: **Medium**, say, and **Medium (Claude Code default)** in its list and tooltip. The tooltip says it is the model's own default (or, when a `maxEffortLevel` or your organization caps the model at that level, the level Claude Code runs it at under that cap), and, when your `~/.claude/settings.json` has a top-level `effortLevel`, that it counts only for older models. Until Claude Code has answered (or if it can't), the entry reads **Default (Opus 5.6's own default)**. A top-level `effortLevel` in a project's settings or in managed settings counts for every model.

To answer, SessionsAI starts Claude Code for a moment in an empty temporary folder, with no session, no hooks and no MCP servers (a configured `apiKeyHelper` runs, as it does for any `claude` start), asks it which model and level it would use, and closes it. Nothing is sent to a model, and no session is saved. The answer is kept for half an hour, or until Claude Code, your `~/.claude/settings.json` or a managed settings file changes.

If your organization's managed settings set the effort for the chat's model (a top-level `effortLevel`, or one under `modelSettings` for that model), that is the level a chat starts at while you haven't picked one. The button shows it, marked **(managed settings)** in its list and tooltip. You can pick any other level, and yours is then the one the button shows and Claude works at; pick **Default** to go back to the managed one. To limit the levels, an organization sets a `maxEffortLevel`, described [below](#where-managed-settings-come-from).

### Where managed settings come from

Your organization can deliver managed settings in several ways: from claude.ai or a Claude apps gateway, through a device-management profile on macOS, through Windows Group Policy or the registry, or as a `managed-settings.json` file with a `managed-settings.d` folder beside it. Claude Code picks among them by its own rules, so SessionsAI asks it which managed settings it applies, with the same short check described above, and the mode, model and effort pickers show those. This check runs whether or not your settings name a model, and it is one per VS Code window, not one per tab. It runs only when a Claude Code tab draws its chat bar and the window's last answer is more than half an hour old, or the managed settings file or a file in its folder has been added, removed or edited since (as well as Claude Code itself or your `~/.claude/settings.json`). Nothing runs on a timer. Each check is one short `claude` start, which runs a configured `apiKeyHelper`; no prompt is sent, so it uses no tokens.

Until Claude Code has answered, the pickers read the managed settings file and its folder directly (`C:\Program Files\ClaudeCode`, `/Library/Application Support/ClaudeCode` or `/etc/claude-code`). The **(Claude Code default)** and **(managed settings)** entries can then be wrong for a moment, and stay wrong with a Claude Code too old to say which managed settings it applies, in these cases:

- the managed settings come from claude.ai or a gateway, a macOS profile, the Windows registry or Group Policy, or a helper program they name;
- those settings exist alongside a `managed-settings.json`, so Claude Code uses them and not the file.

Once a chat runs, Claude Code reports the mode it is in and the model it runs on, and the pickers show those. Whether settings delivered through claude.ai, a profile or the registry are passed on with their mode, model and effort has not been tried on a managed machine.

If a settings file sets a `maxEffortLevel` (such as `"maxEffortLevel": "high"`, or `"modelSettings": { "opus": { "maxEffortLevel": "high" } }` for one model), Claude Code runs any level above it at that cap, a level picked here included. The levels above the cap are greyed out in the list and marked, for example, **(runs at High)**, and the tooltip names the cap and the file that sets it. A level you picked before the cap applied (on another model, say) stays picked and says **(runs at High)** too. When several files set one, the lowest wins, and a `maxEffortLevel` under `modelSettings` replaces its file's top-level one for that model (`"max"` there lifts it). If your organization caps a model's effort on its Claude account and that cap is lower, the chip uses it the same way, and the tooltip names your organization instead of a file. Claude Code applies an organization's cap only when it talks to Anthropic's API, so when a setting such as `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_USE_FOUNDRY` sends it to another provider, the chip ignores that cap too.

As with the model, a new level applies from your next message without restarting Claude Code, and picked while Claude is replying, it takes effect once that reply is done. Every chat the tab starts afterwards uses it too. Pick **Default** again to go back to your Claude Code settings: Claude Code then restarts before your next message (after the current reply, if one is running), so that it picks your settings' level up again. The conversation carries on where it was.

The pick belongs to the tab and doesn't change your Claude Code settings. If you open another session in the same preview tab, the picker goes back to **Default**; a tab you've kept open (or one with a chat running) keeps its pick.

## Notifications

You don't have to watch the tab while Claude works. When a reply finishes, or a permission, plan or question card is waiting for your answer, and the chat's transcript tab isn't the active tab of a focused VS Code window (you switched to another file or tab, or to another app), a notification says so and names the session. Its **Show** button brings the tab back, or reopens the transcript if you closed the tab meanwhile.

Each reply and each card is notified once, nothing is notified while you're looking at the tab, and a turn you stopped yourself isn't notified. A GitHub Copilot CLI chat notifies you of both, too.

If you close the chat's tab while Claude is still replying, the reply goes on without a tab, and nothing is notified when it finishes. Open the session's transcript again before then and the new tab shows the reply finishing; when it finishes while that tab isn't in front, you get the same notification, and its **Show** button brings that tab back.

To turn this off, set `claudeSessions.chatNotifications` to `false`.

## Images

Paste a screenshot or other image into the message box (Ctrl+V, or Cmd+V on macOS), or drag an image file onto the box while holding **Shift**. Without Shift, VS Code opens a dropped file in the editor instead. Each image shows as a thumbnail above the box, with an **×** to remove it, and goes to Claude with your next message. You can also send images with no text.

The box takes PNG, JPEG, GIF and WebP images, up to 10 MB each, 8 per message, and 25 MB for all of a message's images together. Anything else is not added, and a line above the box says why.

Images go with **Chat here** only: pick it in the ⌃ menu next to **Send** to send them. Your message's bubble says how many images went with it, and once the session log has the message the transcript shows them as thumbnails under it.

You can press Enter right after adding an image. If the image is still being read, the message shows as **queued** and goes with it a moment later. An image you add after pressing Enter goes with your next message. If an image can't be read, the message isn't sent: it comes back to the box, and a line above the box says why.

If a message is taken back unsent (with **Stop**, say), its images return to the box with its text. Unsent text survives a reload of the window, but unsent images do not, so paste them again after a reload.

### Pasting text that comes with a picture

Some apps copy a picture of what you selected along with its text: cells copied in Excel, for example, or a passage in Word, PowerPoint or OneNote. When the clipboard holds text, the message box pastes the text and leaves the picture out. Cells from Excel arrive as plain text, a line per row with a tab between columns. Only a clipboard that holds an image and no text, such as a screenshot or an image copied in a browser, is added as an image.

To be sure only text goes in, right-click in the message box and choose **Paste as Plain Text**, next to **Cut**, **Copy** and **Paste**. It puts the clipboard's text where your cursor is, replacing any selected text, and never adds an image. This works in a GitHub Copilot CLI tab too.

## The open file and selected lines

In a Claude Code session, Chat here tells Claude which file you have open and which lines you have selected, as Claude Code's own VS Code extension does. A chip above the message box shows what goes with your next message: the file's path and the selected lines, such as `src/app.ts:12-30`, or just `src/app.ts` when nothing is selected. Hover over it for the full path.

- **What is sent.** With lines selected, Claude gets their line numbers and their text, up to 20,000 characters; past that the text is cut, and Claude is told to read the file for the rest. With nothing selected, Claude gets only the file's path. Paths inside the session's folder are relative to it; files elsewhere go by their full path.
- **Which editor.** The last text editor you used. Clicking into the transcript tab keeps it, so you can select lines, then come back and type. Only the main selection counts when there are several. A notebook cell goes as its notebook's file, with the cell's number. A file you have never saved is sent only when you select lines in it. Other editors, such as the Output panel, leave the last file as it was. Closing the file removes the chip; if it is open in more than one editor group, or in a diff, the chip goes once the last of those tabs closes.
- **Leaving it out.** The chip's **×** leaves it out of your next message. The chip comes back once you select something else, open another file, or send.
- **When nothing goes.** A message that starts with `/` (a slash command), and a message with an `@` mention, go without it: Claude Code reads a mentioned file only in a message of text alone. The chip is struck through while what you have typed holds it back, and its tooltip says why.
- **In the transcript.** Your message's bubble shows the chip under your text. The selected text is not repeated there, and it is left out of the session's title and search. Sessions you ran in Claude Code's own VS Code extension show their file and selection chips the same way.

To turn this off, set `claudeSessions.chatEditorContext` to `false`. GitHub Copilot CLI tabs don't have it.

## Quote in reply

Select text anywhere in the conversation, or in a reply that is still streaming in, and a **Quote in reply** button shows under it. It puts the passage in the message box as a quote (each line starting with `> `) where your cursor was, with an empty line after it for your answer. Nothing is sent until you press Enter.

It works the same in a GitHub Copilot CLI chat. Transcripts with no Chat here, such as VS Code Chat sessions, don't offer it.

## Remote Control

The **Remote Control** button, the icon next to **End chat** above the message box, lets you carry on the chat from claude.ai or the Claude app. Press it, or type `/rc` or `/remote-control` in the message box, and Claude Code gives a link for the session. The button is highlighted while Remote Control is on, and a line above the message box says that it is on, shows the link with **Copy link**, and has **Turn off**. You don't need to send a message first: if no chat is running, Remote Control starts one.

Anyone who has the link can send messages in this chat and answer its permission requests, so share it only with yourself and turn it off when you're done. A permission request answered on the other side closes its card in the tab, marked **Answered through Remote Control**.

Remote Control needs a chat running in the tab. While a message is still waiting for an ended chat to stop, or while the session is open in a terminal, `/rc` stays in the message box and the tab says why. When it is a terminal that has the session, that note has a **Show Terminal** button that takes you to it. Type `/rc` while an ended chat is still finishing its reply and the line above the message box says Remote Control is turning on; it comes on once that chat has stopped, and you can type your next message meanwhile.

Turn it off with the button, **Turn off**, or `/rc off`. It also goes off when you press **End chat** or close the tab, or when Claude Code exits. If Claude Code refuses to turn it on (for example because your organization does not allow it), the tab shows the reason. Changing to a permission mode that restarts Claude Code turns it on again in the new process.

## Start a new session here

**New Session, Chat Here (Claude Code)** (the speech-bubble button at the top of the sidebar, next to +, or the Command Palette) opens a tab for a brand-new Claude Code session, so you don't have to start it in a terminal first.

It starts in your workspace folder; with several folders open you pick one, and with none you choose a folder. If the folder's `.claude/agents/` or your `~/.claude/agents/` has agents, you then pick which one the session starts as (passed as `claude --agent <name>`), or **Default** for none. The tab shows the agent you picked, and the session keeps it for every later message. With no agents there is no such step.

The tab is empty, with the message box on Chat here and the permission picker set as for any chat: whatever mode you pick before the first message is the mode Claude Code starts in. The model and effort pickers show the model and level Claude Code would start on, from your Claude Code settings or, when they give none, as Claude Code reports it (marked **(Claude Code default)** in their lists and tooltips), until you pick something, and a model or effort level picked before the first message is the one the session starts on.

Nothing runs until you send that first message, so closing the tab before then leaves no process and no session behind. The first message starts Claude Code in the background as Chat here does for an existing session. Once Claude Code has started the session, the tab becomes its transcript, named after your first prompt, and the session shows in the sidebar by itself. Until then the tab has no Resume, Continue or Remote Control, since there is no session yet to act on; they appear once it has started.

**New Claude Code Session…** (+) still starts one in a terminal, with a model, effort and agent of your choice. See [Continuing sessions](continuing-sessions.md#start-a-new-session).

### A new GitHub Copilot CLI session

**New Session, Chat Here (GitHub Copilot CLI)**, in the sidebar's **…** menu or the Command Palette, does the same for a brand-new Copilot CLI session. The folder is chosen the same way, and there is no agent step. The tab's tool, model and effort buttons work as in any [Copilot CLI chat](#chat-with-a-copilot-cli-session): what you pick before the first message applies to it.

Nothing runs until you send the first message. That message starts Copilot CLI in the folder with no session to resume, so Copilot CLI makes a new one. Once it has taken your message, the tab becomes that session's transcript, named after your first prompt, and the session shows in the sidebar (when its Copilot CLI chip is on). Every later message continues that session.

If Copilot CLI refuses the first message before taking it (a model your account doesn't have, say), the message goes back to the box and the tab stays a new session, so your next message starts afresh. If Copilot CLI can't be started at all (not installed, say), the tab says why when you send, and your message goes back to the box. The `claudeSessions.copilotCommand` setting says which `copilot` to run.

### Fork a session

**Fork Session** copies a Claude Code session into a new one that carries on by itself, so you can try another direction and keep the original as it is. It's in a card's right-click menu, and in the ⌄ next to **Continue in new session** in a transcript.

A new tab opens with the conversation so far, marked **Not started**, and a **Forked from** label that opens the original. Nothing runs yet, so closing the tab leaves nothing behind. Your first message starts the fork, in the original's folder and with everything above it in Claude's memory. The tab then becomes the new session's own, named "Fork: " and the original's title.

- **Until your first message the tab follows the original.** If you go on chatting there, the new turns show in the fork's tab a moment later, and the fork starts with them.
- **While Claude is replying in the original**, the turn it is on is left out of the fork, and the tab says so. If that is the session's first turn, there is nothing to fork yet, and no tab opens.
- **The original can stay open**, here or in a terminal. A fork is a session of its own, so the two don't get in each other's way, but both work on the same files.
- **Mode, model and effort** start as they would if you went on in the original (see [Where the pickers start](#where-the-pickers-start)), or as you picked them in its tab. You can change them before the first message.
- **Background work stays with the original.** A repeating `/loop` or a `/goal` that is still set can carry on in the fork as well. The tab tells you when the original has one.
- **If the fork can't start**, your message goes back to the box and the tab says why.

[Rewind](#rewind-to-an-earlier-prompt) works in a fork once it has started, also to a prompt from before the fork. If you put files back there, the original's later changes to those files are undone too, and the dialog says so.

#### Fork from an earlier message

To try another direction from a point further back, hover one of your messages in a Claude Code transcript and press the **Fork from here** button (a branching line) at the left of its header row, next to **Rewind**. A fork tab opens with the conversation up to just before that message. The message itself, with its images, is in the box to edit and send. Nothing runs until you send it, and the original keeps everything.

- **Files stay as they are now**, not as they were at that message. To put files back as well, use [Rewind](#rewind-to-an-earlier-prompt), which changes the session itself.
- **It works while Claude is replying**, also where Rewind is greyed out, and with the session open in a terminal.
- **On a message marked sent mid-turn**, the fork holds the turn it was sent in only up to there. The tab says so.
- **On a message from before a compaction**, the fork has the full conversation from then, not the summary. If there was an earlier compaction before the message, the fork has that one's summary and everything since. If Claude Code compacted the conversation by itself right after the message, the button is greyed out, since a fork there would only get the summary.
- **Your first message has no such button**, as there is nothing before it, and neither do slash commands.
- **Mode, model and effort** are the original's newest, not those from back then.
- **The tab doesn't follow the original.** If you rewind the original to before that point before you send, the fork can't start any more. Your message stays in the box, and the tab says why.

### Continue a session in a new tab here

To carry a session from any tool (Claude Code, Copilot CLI or VS Code Chat) over to a fresh Claude Code session in a tab like this, pick **Chat here** in **Continue in New Session with Tool or Model…** (a card's right-click menu, or the ⌄ next to **Continue in new session** in a transcript), or **New Chat here session** in the ⌃ menu next to **Send**. The new tab opens in the session's folder and is sent a handoff of where the session left off at once, so the session starts straight away: Claude summarizes and waits, or carries on with the message you typed. As with any send to another tool, the old transcript tab then closes unless you turned `claudeSessions.closeTranscriptOnResume` off. See [In another tool, or with another model](continuing-sessions.md#in-another-tool-or-with-another-model).

## The to-do list

When Claude keeps a to-do list while it works (its TodoWrite or task tools), the list shows in a panel just above the line that says what the chat is doing, so it stays in view at the bottom of the tab while the conversation scrolls. Its top line says how many items are done and what Claude is on now, and each item shows whether it is done, in progress or not started. The list changes as Claude updates it, during the reply.

Click the top line to fold the list away to that one line, and again to bring it back; it stays folded in that tab. The panel hides when there is no list, and once every item is done and the reply is over.

Recent Claude Code versions only offer these tools for some models and accounts, so many chats never show a list.

A GitHub Copilot CLI chat has the same panel for Copilot's to-do list. Copilot CLI keeps that list in a small database in the session's own folder rather than in its log, and SessionsAI reads it from there, without ever changing it. The list follows Copilot's changes during the reply. Copilot CLI items can also be **Blocked**, shown with their own icon. Reading the database needs a recent VS Code (one whose built-in Node.js includes SQLite, as VS Code 1.148 and later do); on an older one no Copilot CLI to-do list shows. An older Copilot CLI session whose to-do list is in its log shows that list instead.

## Hooks

When one of your Claude Code hooks runs during a chat and blocks something (a `PreToolUse` hook that refuses a command, say), a small line in the reply names the hook and gives its reason, for example "PreToolUse:Bash hook blocked this: …". The blocked tool call shows as declined, not failed, both while the reply runs and in the transcript once it is in the session log.

The transcript does the same for sessions run in a terminal: a call a `PreToolUse` hook refused (by exiting with code 2, or by answering `deny` in JSON) shows as declined, and the Session details panel does not count it as a failure.

- A hook that fails without blocking gets a line with its exit code and error.
- A hook that runs fine and prints something gets a quieter line.
- A hook that prints nothing shows nothing.

Lines for blocked and failed hooks stay until your next message, so you can still see why something stopped after Claude has replied.

What your `SessionStart` hooks print when a session starts, resumes or is compacted is one collapsed row at the top of Claude's reply, such as "SessionStart hooks (3)". Click it, or press Enter or Space on it, to see each hook's line, in the order the hooks finished. If one failed, the row says so, for example "SessionStart hooks (3, 1 failed)". The row appears in every transcript, sessions run in a terminal included, and in Chat here it stays in the same place while Claude works and after the reply ends.

Hook lines need Claude Code 2.1.89 or later; with an older Claude Code the chat works as before, just without them.

## /clear

`/clear` isn't sent from Chat here. In Claude Code it starts a new session, and the tab would go on showing this one, so `/clear` (and its other names, `/reset` and `/new`) stays in the message box and the tab says why. To start afresh, use **Continue in new session**, from the button on that note or the top bar. It opens a new Chat here tab with a handoff of where this one left off (see [Where it opens](continuing-sessions.md#where-it-opens)).

## Slash commands and skills: the / menu

Type `/` at the start of the message box to see what can follow it: first the commands Chat here handles itself (`/rc`, `/clear` and their other names), then the slash commands and skills Claude Code lists for this folder, your project's own included, each marked as a skill or a command.

Later in a message, a `/` at the start of a word (after a space or a new line) opens the list with skills and with your own commands (your project's, yours and your plugins'), as in "tidy this up following /my-style". Claude Code runs its built-in commands, such as `/compact`, and your MCP servers' prompts only when the message starts with them, so those are left out; but Claude reads a skill or one of your own commands named anywhere in the message and loads it itself. With an older Claude Code that does not say which commands are built in, the list there has skills only. A few of Claude Code's built-in skills, such as `/debug`, are meant for you to run and are not loaded this way; start the message with those. A `/` inside a word, a path or a link (`src/app`, `http://`) opens nothing.

Each row shows Claude Code's short description of the command and what it takes after its name, such as `<name>`; an MCP server's prompt (`/mcp__server__prompt`) shows the description its server gives, once a chat in the folder has started that server. A prompt whose name has a `/` in it is listed under that name too, `/` and all. Hover a row for the full description and the command's other names. Keep typing to narrow the list. Typing one of a command's other names, such as `/review` for `/code-review`, finds it too.

Use the arrow keys and Enter or Tab, or click, to put a command in place of what you typed after the `/`, ready for anything you want to add after it; the rest of your message stays as it is, and nothing is sent until you send it. Escape closes the list. A command, or one of its other names, that you have typed out in full goes with one Enter, as before.

- With an older Claude Code that does not report descriptions, the list shows names only.
- In a folder where no chat has run yet, a new session's tab included, the list starts with what another folder listed: Claude Code's own commands and your own skills, without that folder's project ones. It is marked "Not yet confirmed for this folder". Opening it asks Claude Code for this folder's own list in the background, without starting a session or sending anything, and within a few seconds the list becomes this folder's, project skills included. If Claude Code cannot be asked, the list stays as it is, and the **SessionsAI Chat** output channel says why.
- Once a folder's list is known, it is remembered, also in new windows, and each message a chat sends brings it up to date. Before the first message, the list shows the remembered one straight away, and the first time you open it for that folder in a window it is checked in the background, so a skill you have added since shows within a few seconds, without sending anything.
- Before a folder's first message, the skills of your installed Claude Code plugins (`/plugin:skill`) are already marked as skills, as are your own, your project's and the skills claude.ai syncs for you, so a `/` later in the message offers them too.
- Commands Claude Code marks as terminal commands are marked "terminal": some still work here, and the others say so in the reply.

### In a Copilot CLI session

GitHub Copilot CLI runs no slash command sent from Chat here, so the list has skills only: your own and, in a folder you trust, your project's, each marked as a skill. Copilot loads a skill you name in the message, at the start or later on, as in "tidy this up following /my-style". It's Copilot's model that loads it, not a command that runs, so the reply decides how it follows it.

- After you answer **Don't Trust** for a folder, the list has only your own skills there. See [Trusting a folder](#trusting-a-folder).
- Left out: Copilot CLI's built-in skills, skills turned off in its settings, and skills whose `SKILL.md` says `disable-model-invocation: true` (Copilot runs those only when you type them in its own terminal) or `user-invocable: false`.
- The first time you type `/` in a folder, Copilot CLI is asked for the list in the background, without starting a session or sending anything, and the menu opens within a few seconds. Each message a chat sends brings the list up to date, and after ten minutes the next `/` asks again, in a tab that stays open too, so a skill you add shows. A list that could not be read is asked for again by the next `/` once a minute has passed. If Copilot CLI cannot be asked, there is no list, and the **SessionsAI Chat** output channel says why.

## @-mentions: the @ menu

Type `@` at the start of the message box or after a space to mention a file or folder in the session's folder, as you would in Claude Code's terminal. A list of the folder's files and folders opens; keep typing part of a name or path to narrow it. The arrow keys and Enter or Tab, or a click, put `@path` and a space in the box; Escape closes the list. Nothing is sent until you send it. A path you have typed out in full at the end of a message goes with one Enter.

Claude Code reads a mentioned file into your message itself, so Claude sees its content without having to open it; a mentioned folder comes with a list of what is in it. A path with a space in it goes in quoted, as `@"my folder/notes.txt"`. To type one by hand, start it with `@"`, since a space ends a mention that has no quote.

- In a Git repository the list leaves out what `.gitignore` excludes. In any other folder it leaves out `.git` and `node_modules`.
- The list holds up to 5,000 files and folders, the ones nearest the top of the folder first, and says so when there are more.
- It is read when you first type `@` in a tab, and read again when you type `@` more than half a minute later, so new files show up.
- A new session's tab (Start a new session here) lists the folder the session will start in.
- An `@` inside a word, as in an email address, opens nothing.
- Copilot CLI sessions have the @ menu too, without paths that have a space in them. Copilot CLI ends a mention at the first space and has no way to quote one, so such a path can't be mentioned at all; the others go in as `@path` and a space, never quoted. Copilot CLI doesn't read a mentioned file into the message the way Claude Code does: it tells the model about the file, and the model opens it when it needs it, which every mode allows for files in the session's folder.

## Chat with a Copilot CLI session

A GitHub Copilot CLI session's message box starts on **Chat here** as well. Your first message starts Copilot CLI in the session's folder in its long-lived mode (`copilot --headless --stdio`), and the tab keeps that one process for every later message, as a Claude Code chat does. Your messages reach it as typed, so quotes, line breaks, `%`, `$` and backticks arrive as typed, whatever their length. Every message continues the same session and its log.

The reply streams into the tab; one message typed while Copilot is working is queued for the next turn. **Edit** and **Remove** on a queued message work as they do for Claude Code. **Stop** asks Copilot CLI to stop the running turn, and ends its process if the turn hasn't stopped a few seconds later; the next message starts a new one. While the chat is open its process holds the session, so **Resume** and **Continue in terminal** end the chat first, as they do for Claude Code, and closing the tab or **End chat** ends the process.

### While Copilot has something running in the background

A long build, a dev server or a subagent can go on after Copilot's reply has ended. You can send your next message right away. The line above the message box names what still runs, such as **Still running: "npm run build". End chat stops it.**

- **When it ends,** Copilot may go on by itself, to tell you how the build went, say. The line says so. Messages you send meanwhile wait until it's done, and **Stop** ends it.
- **If a subagent in the background needs your approval,** its card stays until you answer. You can send messages while it waits.
- **Stop** during a reply ends the reply and the commands and subagents running in the background. A command Copilot started detached, often a server, goes on. If Copilot CLI doesn't react to **Stop**, SessionsAI ends Copilot CLI itself. On Windows that ends such a server too, and the chat says so.
- **End chat,** closing the tab and closing the window stop all of it, servers too. **Resume**, **Continue in terminal**, sending the session elsewhere and **Rename Session…** end the chat as well, so they ask first and name what would stop. If something may still be running afterwards, a message names it.
- **If Copilot CLI crashes,** a command it was running can go on by itself. The tab names it, a server with its process ID, so you can end it yourself.

### Trusting a folder

A repository can bring its own skills, custom agents, hooks and MCP servers. Chat here loads them only in a folder you trust. Hooks and MCP servers can run commands on your computer without asking you, whatever the permission mode, so trust only folders whose contents you know.

If you already trust the folder in Copilot CLI, nothing asks. Otherwise your first message there opens a question, and is sent once you answer:

- **Don't Trust** sends the message with your own skills and custom agents only. The `/` menu then leaves out the project's skills.
- **Trust for This Session** loads what the repository has.
- **Trust and Remember** does the same, and adds the folder to the ones Copilot CLI trusts, so its terminal doesn't ask either.
- **Cancel**, or Escape, sends this message as **Don't Trust** does. The next message asks again.

You are asked once per folder. Other Copilot CLI chats on that folder use the same answer until you close or reload the window.

- **To change your mind,** reload the window (**Developer: Reload Window**) and send a message: it asks again. To stop trusting a folder you had remembered, take it out of `trustedFolders` in Copilot CLI's `config.json` first.
- **A skill folder you added to Copilot CLI** (`skillDirectories` or `COPILOT_SKILLS_DIRS`) waits for your trust too when it's in the same repository as the chat's folder, or when SessionsAI can't tell where it is. One you added as a relative path, such as `../skills`, always waits.
- **In a trusted folder your own hooks run too,** the ones in your Copilot CLI folder.
- **In a folder you don't trust, Copilot has no `lsp` tool.** That turns off the language servers you set up yourself as well. Skills and agents from your Copilot CLI plugins don't load either.
- **If `COPILOT_ALLOW_ALL` is `true`** in the environment VS Code runs in, Copilot CLI counts every folder as trusted, and so does Chat here, without asking.
- **If Copilot CLI doesn't say whether it trusts the folder,** the chat has your own skills and agents only, and the tab says so.

### When the long-lived mode can't be used

If your Copilot CLI speaks a version of its long-lived mode that SessionsAI hasn't been tested with, or that mode doesn't start, the tab says so once and the chat carries on the way older versions of SessionsAI ran it: each message runs one `copilot --resume=<id> --output-format json` process of its own, with your message on its standard input. Everything below works the same, with five exceptions. Chat here can't ask you about a folder, so Copilot CLI's own rules for one you haven't trusted apply. Copilot CLI has no way to ask you for approval then, so **Ask me** and **Assisted** are not available: the chat goes to **Read only**, and the tab says so. Copilot's questions come in its reply, not on a card. A change of permission mode applies from the next message. And between turns no process holds the session, so Resume works without ending anything.

Images can't be sent to a Copilot CLI session from here: pasting or dropping one shows a note in the box, and only Claude Code sessions take them.

`/clear` is sent like any other message. Copilot CLI doesn't run it as a command here, so it goes to the model, which may clear its own context and carry on in the same session (sometimes by redoing your last request). The tab stays on that session either way.

### What Copilot may do

The permission button in the message box picks what Copilot may do, and whether it asks you first:

- **Ask me** (the default): reading and searching files in the session's folder runs. Anything else, such as a file edit, a shell command, a web address, an MCP tool or a file outside the folder, shows a card for you to answer.
- **Assisted**: as **Ask me**, but a model checks each request first, and what it judges safe runs without a card. See [Assisted](#assisted) before you use it.
- **Read only**: reading and searching files in the session's folder, nothing else.
- **Allow edits** (as `--allow-tool=write`): file edits in the session's folder too, still no shell commands.
- **Allow all tools** (as `--allow-all-tools`): shell commands too; paths stay limited to the session's folder. If a hook asks for your yes, you get a card.

Only **Ask me** and **Assisted** ask for your permission by themselves. In the other three, a tool call the mode does not allow is declined, with a note in the tab naming the mode that would let it run, and Copilot carries on without it. A change applies at once, to the next tool call, even while Copilot is replying. Permission cards that are waiting when you pick another mode are answered by that mode. When you pick **Ask me** or **Assisted**, they wait on for you.

[Copilot's own questions](#when-copilot-asks-you-a-question) aren't permissions, so they show a card in every mode.

The button also decides for a session that runs with Allow All or Assisted permissions in the terminal. The tab says so once, and the terminal keeps its own setting, unless you use **Assisted** here. If Copilot CLI doesn't switch the session to the button's setting, your message isn't sent: it goes back in the box, and the tab says what to do.

What you had Copilot CLI remember in the terminal counts in every mode here, **Read only** included. That is what you answered with "don't ask again … in this repo", and the paths and folders you let it use for the session. For file edits, the answer for the repo covers the session's folder and your computer's Temp folder, not files elsewhere. `/reset-allowed-tools` in the terminal clears the approvals saved for the repo.

**Copilot CLI's sandbox** is on in Chat here when it's on in your Copilot CLI settings, which `/sandbox enable` in the terminal does, with the same rules. The tab says so once.

- **When a change counts:** from your next message, and the tab tells you when the sandbox goes on or off. If Copilot can change your Copilot CLI settings file from inside the sandbox, as in a chat on your home folder, turning the sandbox off or changing its rules counts only once you end the chat and start it again. The tab says that too.
- **Leaving the sandbox:** Copilot can ask to run something outside it. With **Ask me** and **Assisted** you get a card that says so, for that one call. The other three decline it, with a note in the tab. **Allow for this session** and what you had Copilot CLI remember never cover it.
- **Commands that go on running by themselves,** such as a dev server Copilot starts detached, can only run outside the sandbox, so they need your approval each time.
- **MCP servers** run in the sandbox too, unless you turned that off in Copilot CLI. The [agent vault](agent-vault.md) server that SessionsAI gives a session can't start in there, so the chat has no vault tools. With `"sandboxMcpServers": false` under `sandbox` in your Copilot CLI settings it works, but then all your MCP servers run outside the sandbox.
- **If the setting can't be read,** or Copilot CLI doesn't apply it, your message isn't sent: it goes back in the box, and the tab says what to do.
- **If your computer can't run the sandbox,** commands fail, and the tab says why. `/sandbox disable` in the terminal turns it off.
- **On for one terminal session only** (`--sandbox`, `/sandbox enable session`): Copilot CLI doesn't save that, so Chat here can't see it.

A card shows what Copilot wants to do: the whole command, or the file with its change. It works as a [Claude Code card](#permission-cards) does:

- **Allow** lets it run this once.
- **Allow for this session** lets it run, and stops asking about calls like it: file edits in the session's folder, the same command or the same MCP tool. The button's tooltip says what it covers. For some programs that is one subcommand, such as `git status`. For others, such as `node`, it is everything run with that program. It covers a command only while Copilot CLI finds no path outside the folder in it, and Copilot CLI can miss one. It ends when you close the tab, press **End chat** or change the permission mode. The card leaves it out where you should look each time, such as for a file outside the folder, a web address, or a command that writes to a file with `>`, and where Copilot CLI doesn't say which files are involved.
- **Deny** declines it, and asks Copilot to carry on without it.
- **Deny with note…** tells Copilot why, or what to do instead.
- **View diff**, on a file edit, opens a diff of the file as it is now against the file with Copilot's change, one for each file when there are several. The button is missing when Copilot CLI doesn't send the files' whole text. There is no **Edit, then allow**, because Copilot CLI doesn't take a changed version of its edit.

There is no **Always allow** either: nothing you answer here is saved to your Copilot CLI settings. **Stop** while a card waits declines it and stops the turn.

### Assisted

With **Assisted**, Copilot CLI has a model check each thing Copilot asks to do. When the model judges it safe, it runs and you see no card. Anything else shows a card, as in **Ask me**.

**It is not a security boundary.** The model can be wrong, and text in a file or on a web page can mislead it. It can also approve things outside the session's folder: one wrong yes could read or change any file that you can. Use **Ask me** when that matters.

- **The card says why** the model didn't approve, or that the check couldn't run. When the check gets no answer, it can take up to 45 seconds before the card appears.
- **Always a card:** a request to leave the sandbox, a question from one of your hooks, and anything your organization's policy wants a person to approve.
- **Never checked:** reading a file in the session's folder, which runs as in **Ask me**, and what **Allow for this session** covers, which runs even when the model would say no.
- **It uses AI credits.** Each check is a request to a model. Copilot CLI doesn't record what the checks cost, so SessionsAI's [cost figures](usage-and-cost.md#copilot-cli-sessions) leave them out.
- **It needs Copilot CLI 1.0.129 or later,** and your organization's policy can turn it off. When it isn't available, the tab says so, the chat goes to **Ask me**, and your message is sent.
- **In the terminal,** the session is in Assisted too while you use it here. When you pick another mode or end the chat, it goes back to asking about everything. That is also so for a session that ran with Allow All there: the tab tells you, and `/permissions` in the terminal turns Allow All on again. A session that was in Assisted in the terminal stays in it. If VS Code or Copilot CLI closes unexpectedly, the session can stay in Assisted in the terminal. When Copilot CLI did, SessionsAI tells you once you pick another mode, end the chat or go on in the terminal. Your next message in that chat, with another mode picked, puts it back, and so does `/permissions manual` in the terminal.

GitHub describes the mode in [Allowing safe commands](https://docs.github.com/en/copilot/concepts/customizations/allowing-safe-commands).

### When Copilot asks you a question

Copilot can ask you something before it goes on, such as which of two ways you prefer. Its questions come as a card, which works as [Claude's question card](#plans-and-questions) does: one question at a time, or all at once with `claudeSessions.chatQuestionLayout` at `stacked`. **Send answers** sends them, and Copilot carries on with what you said.

- **Kinds of question:** a choice, check boxes, yes or no, or only a box to type in. Choices and check boxes have **Other** for an answer of your own. An answer Copilot suggests is filled in already, and you can change it.
- **Skip** leaves out one question of several, and Copilot gets the answers to the others. Skipping the only question, or all of them, tells Copilot you cancelled, and it may stop there instead of carrying on. Send a message to go on.
- **In every permission mode** the card shows and Copilot waits for your answer, in **Allow all tools** too. So it can be waiting while you're away. A [notification](#notifications) tells you when the tab isn't in front.
- **If you'd rather not be asked,** put `"askUser": false` in your Copilot CLI settings (`settings.json` in your Copilot CLI folder, normally `~/.copilot`). It counts for every chat you start after that, and in the terminal too. Copilot then decides by itself, or asks in its reply.
- **Stop** closes the card and stops the turn. If you end the chat or close the tab instead, Copilot is told that nobody is there to answer, and finishes its turn by itself.

The conversation keeps each question with your answer. Questions Copilot asked in the terminal show the same way when you open their transcript.

### Which model Copilot uses

Next to the permission button, a second button picks the model. It starts on the model the session was last set to, marked **(last used)**, or on **Default** if the session's log doesn't say. Its list has:

- **Default**: no model is passed, so Copilot CLI decides, from its own settings or the session's.
- **Auto**: Copilot picks the model for each turn.
- The models your Copilot CLI version knows, under short names such as **GPT 6.2 Sol**, with the full name beside each. SessionsAI reads this list from `copilot help config` once per window.
- **Other model…**: type a model id the list doesn't have, as you would for `copilot --model`, for example a model newer than your Copilot CLI version. The box opens on the current pick, selected, so typing replaces it. It takes only letters, digits, `.`, `_` and `-`, starting with a letter or digit. An id you type stays in the list for that tab, unless Copilot CLI refuses it.

The list is every model that Copilot CLI version knows, and your account may not have them all. If Copilot CLI refuses a model, listed or typed, the tab shows its error and puts your message back in the box. Copilot CLI keeps a refused model as the session's model, so **Default** would be refused too. The button goes back to the model of the chat's last turn that worked, or else to the model the session was on before, and its tooltip names the refused model, so you can send again at once. It never goes back to a model Copilot CLI already refused: with no other model to go back to, it is on **Default** and the tab asks you to pick another model. When Copilot CLI has refused other models on the session and only Auto has worked since, the open list and the button's tooltip say your account may allow only Auto. The list still offers every model, and the note goes away once another model works. If the list can't be read (no `copilot` on the PATH, say), the button offers Default, Auto and the session's own model only. SessionsAI tries to read the list again a minute later, the next time a Copilot CLI tab needs it.

A change applies from your next message, even one you pick while Copilot is replying. **Default** leaves the session on the model it is on. The pick belongs to the tab and doesn't change your Copilot CLI settings. Hover the button to see which model Copilot answered with last, which is useful with **Auto**.

### Which effort level Copilot uses

A third button, next to the model, picks the reasoning effort: **Default**, **None**, **Minimal**, **Low**, **Medium**, **High**, **Extra high** or **Max**, the levels `copilot --reasoning-effort` takes. **Default** passes no level, so Copilot CLI's own `effortLevel` setting decides, or else the model's own default. A level you pick applies from your next message and stays picked for the tab. It doesn't change your Copilot CLI settings.

The button always starts on **Default**. The level the session's last reply ran at is marked **(last used)** in its list, but isn't picked for you.

Which levels a model takes depends on the model, and **Auto** takes none. While the model button is on **Auto**, the effort button is greyed out and no level is passed; a level you picked before stays and applies again once you pick another model. If the model button is on **Default** and the session runs on Auto, for example because your own Copilot CLI model setting is Auto, the message is sent without a level: the tab says so and sets the effort button back to **Default**. If Copilot CLI refuses a level, which can happen when each message runs in a Copilot CLI process of its own, the tab shows its error, puts your message back in the box and sets the effort button back to **Default**, so you can send again at once.

### What it needs

Chat here runs `copilot` (`copilot.exe` on Windows) from the PATH, or `claudeSessions.copilotCommand`. When npm installed Copilot CLI on Windows, `copilot` is a script, `copilot.cmd`: SessionsAI starts the program it names directly, here and in **Continue in terminal**. If your `terminal.integrated.env.windows` setting has a `PATH`, **Continue in terminal** runs the script instead, so that it finds the Node.js your terminals use. Any other `.cmd` or `.bat`, such as pnpm's, Volta's or one of your own, runs through cmd.exe. That is safe here because your message is not on its command line.

Through a script that runs in cmd.exe, a command that Copilot runs in cmd.exe needs `.\` before the name of a script in the current folder: `.\build` rather than `build`. To avoid that, set `claudeSessions.copilotCommand` to the full path of `copilot.exe`.

The same guards as for Claude Code apply: Chat here refuses while the session is open in one of SessionsAI's terminals, and asks first when something else wrote its log in the last few seconds.
