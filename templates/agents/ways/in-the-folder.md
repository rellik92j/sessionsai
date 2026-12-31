## How work is done here

**In the folder.** Work is done here, in place. There is no branch of your own, no worktree and no pull request, and
nothing is pushed: don't set any of that up. There may be no Git at all, which is fine.

**One worker at a time:** two would write over each other. The orchestrator starts the next one when the last has ended.

- **Checks:** {{TESTS}}
- **Everything else:** the folder's own instructions, such as `CLAUDE.md` or `README.md`.

### Starting an item

1. Claim the item as `worker@<item key in lower case>`, such as `worker@ops-12`.
2. If there is Git, run `git status` first. What is changed already is the user's: leave it as it is, and out of your
   commit. If your item needs one of those files, ask.

### Checking

- Work that has no test is checked by evidence: what you ran or compared, where, and what came out.
- After a change, look at the thing itself again. A command that ended without an error is not evidence.
- Write counts and names, not rows of data. The vault's history keeps what was once written.

### Handing it over

- With Git, commit your own files by name (`git add <file>`), and nothing else. Without Git, list the files you made or
  changed in the handoff, and what a changed one said before.
- The handoff holds the evidence. It is all that a reader has when nothing in the folder shows the work.
- That is as far as a worker goes. It opens no pull request and pushes nothing, also when its first message asks for a
  pull request.

{{LIVE}}

### Reviewing

The orchestrator checks most items itself. A reviewer is for a change with no way back, and for a text that somebody
will follow in an emergency.

- **A report:** get its numbers again yourself, with a read of your own, not the worker's command. Check that it answers
  what the item asked.
- **A text somebody will act on,** such as a runbook: follow it step by step against what is really there, reading only.
  Look for a step that is wrong, missing or in the wrong order, and for one with no way back.
- **A change that waits for the yes:** read how things are now. Would the command do what the handoff says and nothing
  else? Would the check show a failure? Would the way back bring back exactly what was there?
- **A change already made:** read how things are now, and compare that with the item and with what was there before.
