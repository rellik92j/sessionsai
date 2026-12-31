## How work is done here

**Pull requests.** Each item gets a branch and a git worktree of its own, and reaches {{BASE}} through a pull request.

- **Base branch:** {{BASE}}
- **Tests:** {{TESTS}}
- **Everything else** (setup, style, other checks): the repo's own instructions, such as `CLAUDE.md`, `README.md` or
  `CONTRIBUTING.md`.

### Starting an item

1. Work only in the folder you were started in. Never switch another checkout to a different branch.
2. Make a branch from the latest {{BASE}}: the remote's, after `git fetch`, if there is a remote. Name it after the
   outcome, such as `search-finds-closed-items`.
3. Claim the item as `worker@<branch>`. If the claim is refused, leave the branch with `git switch --detach` and delete
   it with `git branch -d <branch>`. Then stop if your first message named the item. If it named none, pick another item
   and go back to step 2.
4. A new worktree has no installed dependencies. Install them, then run the tests before you change anything, so you
   know what failed before you came.

To go on with another worker's item, take its branch too. If another worktree still has the branch open:

- If the branch was pushed, start from its last commit with `git switch --detach`, and push with
  `git push origin HEAD:<branch>`.
- If it wasn't, as with no remote, make a new branch from its last commit, such as `<branch>-2`. Keep the name in the
  assignee, and say so in the handoff.

### Checking

Add or change tests for what now behaves differently, and run the tests again when you are done.

### Handing it over

1. Commit. If the repo is on GitHub and `gh` works, push your branch and open a pull request into {{BASE}}.
2. If not, leave the work committed on your branch and say so in the handoff, with the branch and its last commit. That
   is as far as you go, also when your first message asks for a pull request. Then run `git switch --detach`, so that
   another worktree can open the branch if there is more to do.
3. Link the branch and the pull request, and put your test results in the handoff.

### Reviewing

1. Work only in the folder you were started in. Check out the commit without its branch
   (`git switch --detach <commit>`), after `git fetch` if there is a remote. The worker may still have the branch open.
2. Install the dependencies and run the tests yourself. They have to pass, and would fail without the change.
3. Read all the changes since {{BASE}}, not only the handoff.

### After the yes

The orchestrator merges. A worker never does.

1. Check that the pull request goes into {{BASE}}, that its checks have passed, and that its last commit is the one that
   was reviewed. If not, stop and say so.
2. Merge it the way this repo usually does, with `gh pr merge <number> --match-head-commit <commit>`.
3. If there is no pull request, give the user the commands to merge the branch, and let them run them. The item is
   `done` once they have.

### What waits for the user

Merging, pushing to {{BASE}}, tagging, releasing, publishing and deploying.
