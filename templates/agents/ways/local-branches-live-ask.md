### Changes outside the folder

Outside the folder is all that the repo's files don't hold: a server, a database, the settings of something that is
running, a file somewhere else, a message that gets sent. A merge changes none of it, and has a yes of its own.

- **Reading is free.** Run a command that only reads whenever you need to. If you aren't sure that it only reads, it
  doesn't.
- **A change waits for the user's yes.** Don't run it, or a part of it, or a trial of it. Prepare it, and write in the
  handoff:
  - the exact command, the folder to run it in, and what it changes;
  - whether it comes before or after the merge;
  - how things are now, from a read you just made;
  - the check that will show it worked;
  - the way back, as an exact command, or "there is no way back".
- A copy of live data, made as a way back, isn't committed. One in your worktree is lost with the worktree, so it is no
  way back: put it somewhere that outlasts the worktree, outside the repo. Making it is a change outside the folder too,
  so it waits for the same yes: it is the first step of what you prepare, and the change itself runs only once the copy
  is there. Say in the handoff where the copy will be, and that the user decides when it is deleted.
- Then the item goes to `in_review`, and the user is asked. That is finished work, not a failure.

**To review one,** read how things are now. Would the command do what the handoff says and nothing else? Would the check
show a failure? Would the way back bring back exactly what was there?

**After the yes to one,** whoever hears it makes the change: a worker the user talks to, or the orchestrator.

1. Read how things are now. If that is no longer what the handoff says, stop and say so.
2. Run exactly what the handoff says, and nothing more.
3. Run the check. If it fails, take the way back, check again, and tell the user.
4. Comment with what the user said, what was run and what the check showed.

**What waits here:** every change outside the folder.
