### Changes outside the folder

Outside the folder is all that its files don't hold: a server, a database, the settings of something that is running, a
file somewhere else, a message that gets sent.

- **You make the changes the item asks for yourself,** and only those. Don't stop to ask first, unless the item is wrong
  or leaves a choice open: Claude Code's permission mode decides what the user is asked.
- Before each change, comment on the item with the exact command, how things are now, the check, and the way back as an
  exact command.
- **A way back counts only if it would bring back exactly what was there.** Make sure that it would before you make the
  change. One that wouldn't counts as none.
- **If there is no way back, make one first,** such as a copy of what will be gone. If you can't make one, that change
  waits for the user's yes. Write in the handoff the exact command, how things are now, the check, and that there is no
  way back.
- A copy of live data isn't committed. Say in the handoff where it is, and that the user decides when it goes.
- After it, run the check. If it fails, take the way back, check again, and say so in the handoff.
- If the permission check refuses a command, don't try another way to the same end. Leave the change undone, say in the
  handoff what was refused, and ask the user.

### After the yes

Most changes are made by now. For those, the yes says that the result is right. If the user wants one undone, take the
way back.

If a change waited for the yes, whoever hears it makes the change: a worker the user talks to, or the orchestrator. Read
how things are now. If that is no longer what the handoff says, stop and say so. If it is, run exactly what the handoff
says, and then the check.

Comment with what the user said and what came of it, and move the item to `done` once nothing else of it waits.

### What waits for the user

A change outside the folder that has no way back. Deleting files here that can't be brought back. Releasing, publishing
and deploying.
