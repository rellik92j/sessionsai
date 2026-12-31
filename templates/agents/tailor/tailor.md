Fit this folder's agent vault agents to how I work. They are in `.claude/agents/`: {{FILES}}. What you may change in them is one part, the same in each: from the line `## How work is done here` to just before the next line that starts with `## `. Its `###` headings are inside it. All the rest says what holds everywhere, such as what counts as my yes. Leave it as it is. If I ask for something that goes against it, tell me so instead of writing it.

1. Read the folder, and change nothing yet: its instructions (`CLAUDE.md`, `README.md`), what kinds of files are in it, whether it has Git, commits, a remote and tests, and the part as it is now.
2. Tell me in two or three lines how you think work is done here. Then ask me, in one go, only what the folder can't tell you, at most five questions:
   - Where does finished work end up: a pull request, a branch I merge, this folder, or somewhere else?
   - How do you see that something is right: a test, a check you run, a look at the result?
   - What outside this folder do the agents work on, and which commands only read it?
   - What has to wait for your yes?
   - Is there anything they must never touch?
3. Wait for my answers. Don't guess them.
4. Rewrite the part, the same in each file. Keep its `###` headings, since the agents look for them by name. You may add one, but none with `#` or `##`. Write short instructions to an agent. Name real commands and folders. Put no password or other secret in it. For anything I didn't answer, keep the text that is there. What already waits for my yes, under `### What waits for the user`, stays on that list unless I say to take it off. What I name as waiting is added to the list and replaces nothing on it.
   If my answers would move work from a git worktree for each item to this folder itself, or the other way round, don't write that: other lines and a setting have to change with it. Tell me to rename these files so that they no longer end in `.md`, such as `worker.md.old`, which keeps my own lines, and to run "SessionsAI: Add Agents to a Repo…" for new ones.
5. Show me what you changed, as old and new. Change only the part, in the files named above: no other file, in this folder or outside it, `.claude/settings.json` included, and nothing else outside this folder. Commit nothing. If Git already has agent files in `.claude/agents/`, remind me to commit the changed ones: a worker or reviewer in a worktree gets the committed ones.
