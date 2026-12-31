## How work is done here

**Local branches.** Each item gets a branch and a git worktree of its own on this computer. There is no pull request, and
nothing is pushed: don't look for a remote, and don't set one up. The branch is merged into {{BASE}} on the user's yes.

- **Base branch:** {{BASE}}
- **Tests:** {{TESTS}}
- **Everything else** (setup, style, other checks): the repo's own instructions, such as `CLAUDE.md` or `README.md`.

### Starting an item

1. **In Copilot CLI, get a worktree first.** It makes none for you. If your first message names one, use that. If not, run
   `git rev-parse --path-format=absolute --git-dir --git-common-dir`. If both lines are the same, you are in the main
   folder, which the user works in: change nothing there and switch no branch. Run `git rev-parse --show-toplevel`, which
   gives the repo's top folder, also from a subfolder. Then run
   `git worktree add --detach "<top folder>/.claude/worktrees/worker-<item key in lower case>" <start>`, with {{BASE}}
   for `<start>`. If that folder is there already, end its name in `-2`. Do all of the work in that folder, and read "the
   folder you were started in" below as that one. Every command starts in the main folder again, so begin each
   with `cd <full path of your worktree>`, and give each file by its full path in there.
2. Work only in the folder you were started in. Never switch another checkout to a different branch.
3. Make a branch from {{BASE}}, named after the outcome, such as `search-finds-closed-items`.
4. Claim the item as `worker@<branch>`. If the claim is refused, leave the branch with `git switch --detach` and delete
   it with `git branch -d <branch>`. Then stop if your first message named the item. If it named none, pick another item
   and go back to step 3.
5. If the repo has dependencies, a new worktree lacks them: install them. If it has tests, run them before you change
   anything, so you know what failed before you came.

To go on with another worker's item, take its branch too. If another worktree still has the branch open, make a new one
from its last commit, such as `<branch>-2`, keep the name in the assignee, and say so in the handoff.

### Checking

Where there are tests, add or change them for what now behaves differently, and run them again when you are done. Where
there are none, look at the result itself, and write down what you ran or compared and what came out.

### Handing it over

1. Commit on your branch, and don't merge it. Then run `git switch --detach`, so that another worktree can open the
   branch if there is more to do.
2. Put the branch, its last commit, your evidence and the command that merges it in the handoff:
   `git merge --no-ff <branch>`, run in the main folder.

An item that only changes something outside the folder has no commit and nothing to merge. Run `git switch --detach` all
the same. Its handoff says that there is no commit, and is all that you hand over.

That is as far as a worker goes. It opens no pull request and pushes nothing, also when its first message asks for a pull
request.

{{LIVE}}

### Reviewing

If the handoff says that there is no commit, stay in the folder you were started in, and review the change as **Changes
outside the folder** says. If there is a commit, check it as below. If the item has such a change as well, check both:
the change as that part says, and the commit as below.

1. **In Copilot CLI, get a worktree first,** unless your first message names one. If
   `git rev-parse --path-format=absolute --git-dir --git-common-dir` gives the same line twice, you are in the main
   folder, which the user works in: switch nothing there. Run `git rev-parse --show-toplevel`, which gives the repo's
   top folder, also from a subfolder. Then run
   `git worktree add --detach "<top folder>/.claude/worktrees/reviewer-<item key in lower case>" <commit>`. If that
   folder is there already, end its name in `-2`. Read "the folder you were started in" below as that one. Begin each
   command with `cd <full path of your worktree>`, and give each file by its full path in there. Once your verdict is
   written, remove the worktree from the main folder: `git worktree remove --force <full path of your worktree>`.
2. Work only in the folder you were started in. Check out the commit without its branch
   (`git switch --detach <commit>`). The worker may still have the branch open.
3. If there are tests, run them yourself. They have to pass, and would fail without the change.
4. Read all the changes since {{BASE}}, not only the handoff. Follow a text that somebody will act on, such as a
   runbook, step by step against what is really there, without changing anything.

### After the yes

To a merge (for a change outside the folder, that part says what to do):

1. Check that the branch's last commit is the one that was reviewed, that the main folder has {{BASE}} checked out, and
   that `git status` shows no changed file of the repo there. Untracked files, such as `.claude/worktrees/`, don't
   matter: Git itself stops a merge that would write over one. If not, stop and say so.
2. The orchestrator runs `git merge --no-ff <branch>` in the main folder. A worker gives the user that command instead.
3. If it conflicts, run `git merge --abort`, and say which files.

The item is `done` once the merge is made and nothing else of it waits. One with nothing to merge is `done` once its
change outside the folder is made and checked, and nothing else of it waits.

### What waits for the user

Merging, committing to {{BASE}}, tagging, releasing, publishing and deploying. Also what **Changes outside the folder**
says waits.
