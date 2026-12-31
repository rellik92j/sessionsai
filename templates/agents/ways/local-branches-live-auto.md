### Changes outside the folder

Outside the folder is all that the repo's files don't hold: a server, a database, the settings of something that is
running, a file somewhere else, a message that gets sent. A merge changes none of it, and always waits for a yes.

- **You make the changes the item asks for yourself,** and only those. Don't stop to ask first, unless the item is wrong
  or leaves a choice open: Claude Code's permission mode decides what the user is asked.
- Before each change, comment on the item with the exact command, how things are now, the check, and the way back as an
  exact command.
- **A way back counts only if it would bring back exactly what was there.** Make sure that it would before you make the
  change. One that wouldn't counts as none.
- **If there is no way back, make one first,** such as a copy of what will be gone. If you can't make one, that change
  waits for the user's yes. Write in the handoff the exact command, the folder to run it in, whether it comes before or
  after the merge, how things are now, the check, and that there is no way back.
- A copy of live data isn't committed. One in your worktree is lost with the worktree, so it is no way back: put it
  somewhere that outlasts the worktree, outside the repo. Say in the handoff where it is, and that the user decides when
  it goes.
- **A change that needs the merged work waits too,** since the merge does. Write it in the handoff the same way, with
  its way back.
- After it, run the check. If it fails, take the way back, check again, and say so in the handoff.
- If the permission check refuses a command, don't try another way to the same end. Leave the change undone, say in the
  handoff what was refused, and ask the user.

**To review one,** read how things are now. For a change already made, compare that with the item and with what was
there before. For one that waits: would the command do what the handoff says and nothing else, and would the check show
a failure?

**After the yes to one that waited,** whoever hears it makes the change: a worker the user talks to, or the
orchestrator. Read how things are now. If that is no longer what the handoff says, stop and say so. If it is, run
exactly what the handoff says, then the check, and comment with what the user said and what came of it.

**For a change already made,** the yes says that the result is right. If the user wants it undone, take the way back.

**What waits here:** a change outside the folder that has no way back, and one that needs the merged work.
