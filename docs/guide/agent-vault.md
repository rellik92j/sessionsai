# The agent vault server

An agent vault is a folder where agents keep track of their work: the tasks, who has claimed which, and what each session handed on to the next. Agents reach it through its MCP server, under the name `agent-vault`, so their tools are `mcp__agent-vault__*` in Claude Code. SessionsAI comes with that server, so the Claude Code and GitHub Copilot CLI sessions it starts can reach your agent vault without an `agent-vault` entry in your own config.

It is off until you turn it on.

## Getting started: creating an agent vault

If you have no agent vault yet, SessionsAI can create one. Click **Create Agent Vault…** in the [Agent Vault view](#the-agent-vault-view), which has the button while no vault folder is set, or run **SessionsAI: Create Agent Vault…** from the Command Palette at any time.

1. **Pick a folder.** An empty folder becomes the vault. If the folder has files in it, even hidden ones, SessionsAI offers to create the vault in a new `agent-vault` folder inside it, so your files stay as they are.
2. **Name the first project.** A project holds the work on one codebase or goal. You can [add more](#adding-another-project) later.
3. **Give it a key**, 2 to 10 letters and digits, such as `APP`. Items are numbered with it: `APP-1`, `APP-2`.
4. **Check what will be made, and click Create.** Nothing is created or changed before that, so you can leave at any step.

The new vault has the project and a `PROTOCOL.md`: the rules agents follow in the vault, such as how to claim an item and what to write before they stop. That file is yours. Change it to fit how you work; SessionsAI never writes to it again.

SessionsAI then sets `claudeSessions.agentVault.folder` to the vault, and offers to give it to the sessions it starts. Click **Turn On** to do that. It is the same as step 2 of [Turning it on](#turning-it-on), and nothing is turned on without the click. It also offers to [add agents to a repo](#adding-agents-to-a-repo).

### The vault's history

A new vault is a Git repository of its own, in which every change is a commit signed with your Git name. That is where [an item's history](#an-items-history) comes from, and how a wrong change can be looked up and taken back. If Git has no name and email set, SessionsAI asks for them and keeps them for this vault only.

To make no repository, click **Create Without History** instead of **Create**. The vault works the same, but it keeps no history. Without Git installed, a new vault keeps no history either. To start one later, run `git init` in the vault's folder; agents' sessions commit to it from the next one you start. Git needs a name and an email address for that (`git config user.name` and `git config user.email`). Without them nothing is committed, though agents are still told that every change is.

### Folders a vault can't go in

SessionsAI changes nothing in these, and lets you pick another folder:

- **A folder in a Git repository.** Every change to the vault would commit your unfinished work in that repository too.
- **A folder that is already an agent vault.** SessionsAI offers **Use This Vault**, which only sets the folder setting.
- **A vault with no `PROTOCOL.md`**, since it may be your personal vault, and a folder inside another vault.

If Git itself started VS Code, such as to write a commit message, SessionsAI may refuse to create a vault at all, since Git would then use that repository for it. Close VS Code, open it yourself, and try again. A vault you already have still works then, and its changes go only to its own repository.

## Adding agents to a repo

With a vault, you still need agents that know how to work from it. **SessionsAI: Add Agents to a Repo…** writes three agents, for Claude Code and GitHub Copilot CLI, into the `.claude/agents/` folder of a repo, or of a folder without Git:

| Agent | What it does |
|---|---|
| `orchestrator` | Plans the work as items, starts workers and reviewers when you say so, checks what comes back, and asks you before it merges or applies anything. It does no item's work itself. |
| `worker` | Claims one item, does it, and stops where you decide: at an open pull request, a finished branch, or finished work in the folder. |
| `reviewer` | Checks a finished item's result, and writes a verdict on the item. It changes nothing. |

They work in both tools from the same files: see [the agents in GitHub Copilot CLI](#the-agents-in-github-copilot-cli) for what is different there. Run the command from the Command Palette or the Agent Vault view's **…** menu, both once a vault folder is set, or click **Add Agents…** in the message after you create a vault.

1. **Pick the folder.** The folders open in this window come first, starting with those no project uses. Then come the folders saved for the vault's projects, and folders where sessions worked on their items. Each row says whose the folder is. **Choose a folder…** takes any other. A folder inside a repo, or a worktree of it, stands for the repo's main checkout.
2. **Choose whose agents they are.** This is asked only if the folder doesn't say. A folder that is saved for a project, or that has a project's agents, is that project's. For any other, pick a project, or **New project for this folder…**, which asks for a name and a key as in [Adding another project](#adding-another-project) and then goes on here. A project that works in another folder can be picked too, for a second clone of its repo, say. Its workers go on starting in its own folder. Right after you create a vault, its first project is taken without this question.
3. **Choose how work is done there**: pull requests, local branches, or in the folder. See [How work is done in the folder](#how-work-is-done-in-the-folder).
4. **Choose what agents may do outside the folder**, such as on a server or in a database. This isn't asked for pull requests. See [Changes outside the folder](#changes-outside-the-folder).
5. **Name the commands that make such changes**, such as `kubectl apply, psql`, or leave the box empty. This is asked only if you chose **Ask before each change**. See [Rules for your own commands](#rules-for-your-own-commands).
6. **Check the base branch**, which workers start from and finished work goes into, **and the test command.** Leave the test command empty to have the agents look in the repo's own instructions. For work in the folder there is no branch to ask for, and the command is for any check you have. Leave it empty if there is none.
7. **Check the list of files, and click Add.** Nothing is written before that. The list also says how work will be done, whether Git will track the files, and what else to know about this folder.

A file that is already there is never written over. If it says to work in another way than you just chose, or SessionsAI can't read how it works, the list in step 7 names it. For a fresh copy, rename or delete the file and run the command again. The files are yours: change them to fit how you work, or [have Claude do it](#tailoring-the-agents-with-claude).

SessionsAI then offers to [have Claude Code and Copilot CLI ask before a merge, release or publish](#what-keeps-the-agents-from-merging-by-themselves), and before the commands you named, and to use the new worker for that project. **Use for … Workers** saves the folder and the agent in `claudeSessions.agentVault.projects`, so [Start a Worker](#starting-a-worker-on-an-item) no longer asks for them. For work in the folder it also saves `"worktree": false`, so that Start a Worker makes no worktree. **Tailor with Claude…** is in the same message, which comes back with the other button after you click one.

**If the project's workers start in another folder**, the button is **Move …'s Workers Here…** instead. It asks first, and says what changes in the setting. Nothing changes in the other folder. The question also says how to move the workers back. If the other folder's `worker.md` holds this project's agent named `worker`, run the command for that folder: the message offers the move also when the agents were all there already. Otherwise, change the project's entry in `claudeSessions.agentVault.projects` back yourself.

**Commit them, or keep them to yourself.** Everyone who has the repo gets committed agents, along with your project's key. A repo that already has agents in Git needs these committed too before a worker can start as one of them in a worktree (see [Starting a worker on an item](#starting-a-worker-on-an-item)).

**To plan and hand out work**, [start a new Claude Code session](continuing-sessions.md#start-a-new-session) in the repo and pick the `orchestrator` agent. It needs the vault too, so [turn that on](#turning-it-on) first.

**If the folder has another project's agents,** SessionsAI stops before it adds anything:

- If the agents work on a project whose own folder is another one, it says so. **Go On for …** adds the missing agents for that project anyway.
- If the files there name more than one project, or another one than the folder is saved for, no agents are added. The message names each file and its project. [Put that right](#if-a-repo-got-another-projects-agents) first.
- A folder of an archived project gets no agents either.

SessionsAI refuses a repo whose `.git` folder is bare and whose checkouts are all worktrees, a vault's folder, your own `~/.claude` folder, and a repo whose `.claude` or `.claude/agents` is a link to somewhere else.

### How work is done in the folder

Each agent file is a role plus one part, under the heading "How work is done here". The role says what that agent does in any folder, such as which item a worker takes and what counts as your yes. The part is the same in all three files and says how work is done in this one. It is yours to change, by hand or [with Tailor](#tailoring-the-agents-with-claude). By hand, make the same change in all three, and keep its headings, since the agents look for them by name.

There are three ways to start from. The one that fits what SessionsAI finds in the folder is offered first:

| Way | Who it is for | What happens to an item | Offered first in |
|---|---|---|---|
| **Pull requests** | You look over finished work as a pull request on GitHub. | It gets a branch and a Git worktree of its own, and ends in a pull request. The orchestrator merges it after your yes. | a repo with a remote |
| **Local branches** | You want a branch for each item, and no pull requests. | It gets a branch and a Git worktree of its own on this computer. The orchestrator merges the branch into your base branch after your yes. Nothing is pushed, even if the repo has a remote. | a repo with no remote |
| **In the folder** | You want the files changed where they are, such as notes or reports, also in a folder without Git. | The worker changes the files where they are, one worker at a time. There is no branch and no pull request. If the folder has Git, the worker commits its own files there. | a folder without Git, or a repo with no commit yet |

Pull requests and local branches need a Git repository with at least one commit. If you choose one of them where that is missing, SessionsAI says what to do first and lets you choose again.

**Pull requests without a GitHub remote, or without the GitHub CLI (`gh`):** a worker stops at a commit on its own branch and names it in its handoff. The orchestrator then gives you the commands to merge it.

### Changes outside the folder

Some work changes more than files: a server, a database, the settings of something that is running. For local branches and work in the folder, you choose what agents may do there:

| Choice | What it means |
|---|---|
| **Ask before each change** | The agent only reads there. It writes the exact command, a check and a way back on the item, and the change is made after your yes. |
| **Leave it to Claude Code's permission mode** | The agent makes the changes its item asks for by itself. **You may not be asked at all**: in **Auto**, Claude Code's own check decides, and it can let a change through, even a permanent delete. In GitHub Copilot CLI, the mode you started that in decides. The agent notes each change on the item first, with a way back. A change it can make no way back for waits for your yes, and with local branches so does one that needs the merged work. |

Both are instructions to the agents, and nothing enforces them. With the first one, SessionsAI can have Claude Code and Copilot CLI ask before the commands you name, which catches many slips but not every way to make a change: see [Rules for your own commands](#rules-for-your-own-commands). If a wrong change would do real harm, choose the first one, and give the agents a login that can only read.

To choose differently later, [ask Claude to change it](#tailoring-the-agents-with-claude). Or delete the three files and run Add Agents again. First copy anything you changed in them. If you had rules added for your own commands and now leave changes to the permission mode, take those rules out of `.claude/settings.json` yourself, and delete [Copilot CLI's hook](#the-hook-for-github-copilot-cli): they ask in every mode.

### The agents in GitHub Copilot CLI

GitHub Copilot CLI finds the agents in `.claude/agents/` too, and each file names its tools for both. In a terminal, start `copilot --agent orchestrator` or `copilot --agent worker` in the repo. Or pick the agent when you [continue a session in Copilot CLI](continuing-sessions.md#for-github-copilot-cli). The agents need the vault's server: SessionsAI [gives it](#turning-it-on) to the sessions it starts, and one you start yourself needs an `agent-vault` server in your own Copilot CLI config. [Start a Worker](#starting-a-worker-on-an-item) starts Claude Code only.

They do the same work by the same rules. What is different:

- **The worktree is an instruction there, and nothing enforces it.** Claude Code gives a worker or reviewer that the orchestrator starts a worktree of its own. Copilot CLI doesn't, so the agents are told to make one under `.claude/worktrees/`, such as `worker-app-12`, and to work only in there. A weaker model can miss that and change files, or switch the branch, in your own checkout. Don't use Claude Haiku 4.5 for workers: it did so when we tried it. To be sure, make a worktree yourself and start the worker in it. Git has to have the agents then, since Copilot CLI looks for them in the worktree only.
- **You remove the worker's worktree**, with `git worktree remove <folder>`, once its item is done. SessionsAI only removes the ones it made.
- **The [rules that ask](#the-rules-that-ask) don't work there.** Copilot CLI doesn't follow `permissions.ask` in `.claude/settings.json`. Add Agents can add [a hook](#the-hook-for-github-copilot-cli) that has it ask before the same commands. Without the hook, a session with all tools allowed can merge, release or publish with no question. The agents are told to wait for your yes either way.
- **The orchestrator starts workers and reviewers by itself** when you say so. Only its instructions keep it to those two kinds of agent. A worker that it started can't ask you anything, so it stops when its item is In review.
- **The reviewer has no tool that edits files**, but it has a terminal, for the tests, and a command there can change a file. In Claude Code it is the same.
- **A notice at the start** says that some fields, such as `isolation` and `effort`, are ignored. Those are Claude Code's, and you can leave them.
- **The model** is the one your session runs on, for all three.

**Agents you added with SessionsAI 0.6.106 or earlier** can't use the vault in Copilot CLI, because their tools have Claude Code's names only. Add Agents says so if all three files are there. To get new ones, see [changing them over](#changing-over-agents-from-06103-to-06106).

### Tailoring the agents with Claude

The text on how work is done is a starting point. **SessionsAI: Tailor Agents with Claude…** opens a Claude Code session that fits it to your folder: your real commands, how you check that something is right, and what has to wait for your yes.

Run it from the Command Palette or the Agent Vault view's **…** menu, both once a vault folder is set, or click **Tailor with Claude…** in the message at the end of Add Agents.

1. **Pick the folder** with the agents. A folder inside a repo, or a worktree of it, stands for the repo's main checkout.
2. **Send the message** that waits in the new Chat here tab. Nothing runs before that, and you can add to it first. With `claudeSessions.agentVault.startWorkerIn` set to `terminal`, a terminal opens instead and the message is sent at once.
3. **Answer Claude's questions**, five at most: where finished work goes, how you see that it is right, what the agents work on outside the folder, what waits for your yes, and what they must never touch. Claude reads the folder first and changes nothing until you answer.
4. **Read the old and the new text**, which Claude shows you at the end. If Git has the agents, commit the changed files: a worker or reviewer in a worktree gets the committed ones.

**What Claude may change** is one part, the same in every file: from the heading "How work is done here" to the next heading of the same size. The rest says what holds everywhere, such as what counts as your yes. If you ask for something that goes against it, Claude is told to say so instead of writing it.

**That limit is an instruction.** SessionsAI doesn't change your agents itself and doesn't check the result, so read the new text before you rely on it. Claude Code guards the `.claude` folder, even if one of your rules allows the edit: in **Ask me** and **Accept edits** it asks you first, in **Auto** its own check decides, and in the `dontAsk` mode it refuses. In the `bypassPermissions` mode there is no such guard: Claude Code writes there without asking you.

**To move between a worktree for each item and work in the folder itself**, don't use Tailor. Other lines in the files and a setting have to change too. Rename the three files so that they no longer end in `.md`, such as `worker.md.old`, and run Add Agents again for new ones. Then use Tailor for what you want to keep from the old ones.

**Agents from SessionsAI 0.6.103 to 0.6.106** have no such part, because how work is done is mixed in all through. The same command [changes them over](#changing-over-agents-from-06103-to-06106) to the new kind.

**Other agents:** only `worker.md`, `reviewer.md` and `orchestrator.md` are looked at. One without that part, or with its heading twice, is left out, and a message names it. If none has the part, SessionsAI says why and starts nothing. It also refuses the folders that Add Agents refuses.

The session starts with no agent. If your Claude Code settings name one in `agent`, Claude Code uses that one all the same, and an agent such as `orchestrator` can't edit files. Take the setting out while you do this.

#### Changing over agents from 0.6.103 to 0.6.106

You don't have to. Those agents keep working as they did, since SessionsAI never writes over them. To move to the new kind, first finish the items that are in progress or in review, since they were begun by the old rules. Then either change the agents over with Tailor, as below, or start afresh: rename all three files so that they no longer end in `.md`, such as `worker.md.old`, and [run Add Agents again](#adding-agents-to-a-repo). The old files keep your own lines, for you to copy over. If Git has the agents, commit the new ones.

To change them over, run **SessionsAI: Tailor Agents with Claude…** and pick the folder. The agents you have there stay in use, and as they are, until you say yes in the Claude Code session.

1. **Answer the questions** of [Add Agents](#adding-agents-to-a-repo): how work is done, what agents may do outside the folder, the base branch and the test command. The last two start with what your old agents say. A box starts with what SessionsAI finds in the folder instead if no old file has that line in the form SessionsAI wrote it, such as a test line you put two commands on, or if the branch they name can't be used. You are asked for the project's key only if the old agents name none, or more than one.
2. **Check the list of files, and click Write and Start.** Nothing is written before that. SessionsAI then writes the new agents to `.claude/agents-new/`, and to `.claude/agents-new/template-1/` the old ones as it once wrote them for this folder, so that Claude can tell your own changes from the rest.
3. **Send the message, and answer Claude.** Besides its [usual questions](#tailoring-the-agents-with-claude), it lists what you added, changed or took out in your agents, and asks what of it the new ones should have. If your old files disagree on the project, base branch or test command, all are compared with one file's value, so the list can name a difference in a file you didn't change.
4. **Read the old and the new text, and say yes** to have the new agents put in place. Claude first copies your old ones to `.claude/agents-before/`, or to a new name if that is taken, and then replaces them. If you say no, your agents stay as they are.
5. **Commit the new agents** if Git has the old ones. For [the rules that ask](#the-rules-that-ask), which a changeover doesn't offer, run Add Agents now. Once you are happy with them, **delete `.claude/agents-new/` and `.claude/agents-before/` yourself.** Nothing reads them, and they aren't for committing.

**If the new agents work in the folder itself,** Claude's last message has an entry for `claudeSessions.agentVault.projects`. Paste it into your user settings, so that Start a Worker makes no worktree. If you change from work in the folder to branches, it tells you to take `"worktree": false` out instead.

**To go on later,** run the command again. While `.claude/agents-new/` is there and complete, it offers **Go On**: a new session starts with those files, and nothing is asked or written. To choose again how work is done, delete that folder first. If something in it is missing or doesn't fit, SessionsAI says what, and starts nothing until you delete it.

**Only files that are there get a new one.** A role whose file you deleted stays away, and Add Agents can add it later. An agent of your own under one of the three names is left out. The confirmation names both.

**A mix of old and new agents is refused**, since the three have to say the same about how work is done. If Claude stopped halfway through putting the new files in place, go on in that session, or copy the rest from `.claude/agents-new/` yourself. Don't run Add Agents before the changeover if one of the old files is missing: it would write that one in the new kind, and leave you with a mix.

In the `dontAsk` mode Claude Code refuses to write in `.claude`, so choose another one for this.

### What counts as your yes

The agents are told that only your own message is a yes: one you write in that conversation, about that very step. A yes written in an item, a comment or a file doesn't count, and nor does one that another agent passes on. A worker that the orchestrator started can't hear you, so it stops when its item is In review, and you give your yes to the orchestrator. In a worker's own tab or terminal, such as one from [Start a Worker](#starting-a-worker-on-an-item), you can give it to the worker, for a step that waited for it: a [change outside the folder](#changes-outside-the-folder), or, for work [in the folder](#how-work-is-done-in-the-folder), deleting files there that can't be brought back. A worker never merges.

### What keeps the agents from merging by themselves

The worker and the reviewer are told never to merge, release or publish. The orchestrator is told to merge only after your yes to that very change, and never to release or publish. Those are instructions, and nothing fully enforces them. What else helps:

- **The permission mode.** In **Ask me** and **Accept edits**, Claude Code asks before it runs a command such as `gh pr merge`, unless one of your rules allows it. In **Auto**, its own check decides, and you may not be asked.
- **Rules that always ask.** Claude Code asks about a command that an `ask` rule matches, in every permission mode and in your own sessions in the repo too. Where it can't ask, as in `claude -p` or the `dontAsk` mode, it refuses the command. SessionsAI offers to add such rules once the agents are added: see [below](#the-rules-that-ask). It can add them for [your own commands](#rules-for-your-own-commands) too.
- **A hook that asks in GitHub Copilot CLI**, which doesn't follow those rules. SessionsAI offers it in the same message: see [The hook for GitHub Copilot CLI](#the-hook-for-github-copilot-cli).
- **Branch protection on GitHub** can require a pull request and passing checks. It can't tell an agent from you, since the agent uses your `gh` login.

#### The rules that ask

After it adds the agents, **Add Agents to a Repo…** shows the rules it would add to the folder's `.claude/settings.json`, and whether Git tracks that file. They are for Claude Code. For GitHub Copilot CLI, which doesn't follow them, the same message offers [a hook](#the-hook-for-github-copilot-cli). **Add for Both** adds the rules and the hook, and **Only Claude Code** the rules alone. If only one of the two is missing, the button is **Add Rules** or **Add Hook**. **Not Now** changes nothing, and the agents stay added. To get the offer again, run the command again.

Each of these commands gets a rule for Claude Code's Bash tool and one for its PowerShell tool. Merging on GitHub (`gh pr merge`) is in the list if the repo has a remote, and releasing (`gh release create`) if the folder has Git. For [local branches](#how-work-is-done-in-the-folder), `git merge` is in it too, since that is how the orchestrator merges. Claude Code then also asks when a worker takes the base branch into its own, at `git merge --abort`, and when you have it merge something in a session of your own there. If nothing fits, as in a folder of notes without Git, and you named no command, no rules are offered. The publish commands depend on what is at the folder's root:

| At the root | Commands |
|---|---|
| `package.json` | `npm publish` |
| `package.json` and `pnpm-lock.yaml` | also `pnpm publish` |
| `package.json` and `yarn.lock` | also `yarn publish` and `yarn npm publish` |
| `package.json` of a VS Code extension | also `vsce publish`, with `npx` too, and `ovsx publish` |
| `Cargo.toml` | `cargo publish` |
| `pyproject.toml` or `setup.py` | `twine upload`, `uv publish` and `poetry publish` |

SessionsAI only adds rules that are missing, and changes nothing else in the file. Rules you keep in `.claude/settings.local.json` count as there. If it can't change the file safely, such as one with a comment in it, it leaves the file as it is, says why, and gives you the rules to paste.

**Add your own for any other way your repo publishes**, such as `npm run release` or `docker push`. To keep all of them to yourself, put them in `.claude/settings.local.json` instead:

```json
{
  "permissions": {
    "ask": [
      "Bash(gh pr merge *)",
      "Bash(gh release create *)",
      "Bash(npm run release *)",
      "PowerShell(gh pr merge *)",
      "PowerShell(gh release create *)",
      "PowerShell(npm run release *)"
    ]
  }
}
```

**What these rules don't stop.** They match the start of the command as it is written, so the same thing written another way gets past them:

- inside `sh -c "…"`, or by the full path of `gh`
- with an option before the subcommand, such as `gh -R owner/repo pr merge`, `gh pr -R owner/repo merge` or `git -C <folder> merge`
- through `gh api`, or in a script that publishes

A mod you installed in Claude Code can also approve a call before the question is asked. Claude Code's [permissions page](https://code.claude.com/docs/en/permissions#precedence-among-rules-hooks-and-mods) says when.

**Commit the file if you want the rules everywhere.** **Start a Worker** passes them on to a worker in its own worktree even when they are not committed, and so does SessionsAI when you [continue the worker's session](#continuing-a-workers-session) later. A worktree you make yourself has only what is committed.

#### The hook for GitHub Copilot CLI

A hook is a small script that Copilot CLI runs before each shell command. This one looks for the commands above, and for [the ones you named](#rules-for-your-own-commands), and has Copilot CLI ask you before it runs them: also when all tools are allowed, in your own sessions in the folder, and when a subagent runs the command. It finds them with options between the words too, such as `git -C <folder> merge` or `gh -R owner/repo pr merge`, and with a version, such as `npx npm@latest publish`. A yes covers the whole command.

The commands you named in an earlier run are in it too. SessionsAI reads them from their rules, in `.claude/settings.json` and in `.claude/settings.local.json`. So if you commit the hook's file, others get the commands you named only in `settings.local.json` too. **Other rules you wrote yourself aren't in the hook**, such as those for `npm run release` in the example above. If you have some for Bash or PowerShell, the message names one. To have the hook ask there too, [name the command later](#rules-for-your-own-commands), as the end of that part says.

It is in a file of its own, `.github/hooks/sessionsai-ask-first.json`. Claude Code doesn't read it. The commands are listed near its end, under `env`. To take the hook away, delete the file.

| Where Copilot CLI runs | What happens |
|---|---|
| A terminal | It asks you, yes or no. With **Assisted** permissions there, see below. In Autopilot it refuses the command. |
| `copilot -p` | It refuses the command, since nobody is there to ask. With `--assisted-approval`, a model decides. |
| [Chat here](chat-here.md#what-copilot-may-do), in **Ask me**, **Assisted** and **Allow all tools** | A card asks you. |
| Chat here, in **Read only** and **Allow edits** | The command is declined, as every command is. |

**What it doesn't stop.** It helps against a slip. The firm way to protect a branch is branch protection on GitHub.

- **In Assisted, in a terminal, a model may answer the question for you.** Copilot CLI has a model look at each request first there. If the model says yes, the command runs and you aren't asked. That doesn't happen in Chat here.
- **A folder you haven't trusted in Copilot CLI** asks nothing, because hooks don't run there.
- **A worktree without the file** asks nothing. A worktree has only what is committed, so commit the file if you start Copilot CLI in one. A worker that your session in the main folder starts is covered.
- **What the command doesn't say** isn't seen: a script file, `npm run release`, `gh api`, a push straight to the base branch, or a merge through GitHub's MCP server.
- **Some other ways to write the command** aren't seen either, such as its name in a variable (`$g = "git"; & $g merge`), `Start-Process git` with the arguments in a list (`@('merge', 'side')`), `git -C $(…) merge` with a blank in the brackets, or the second word of a command you named in quotes (`kubectl "apply"`).
- **It also asks where the words are only mentioned**, as in a commit message, a pull request's text or a search. `copilot -p` and the cloud agent refuse the command then.
- **An agent can change the file**, and `disableAllHooks` in the repo's Copilot settings turns every hook off.

**If you commit it, everyone who has the repo gets it.** So does Copilot's cloud agent on GitHub. It has nobody to ask, so by GitHub's documentation it refuses these commands.

**It takes a moment:** on Windows about 0.4 seconds before each shell command.

If you run Add Agents again and name other commands, they are added to the file, and the ones in it stay. If you changed the file yourself, SessionsAI leaves it as it is and gives you the new text to copy.

#### Rules for your own commands

If you choose **Ask before each change**, the agents wait for your yes before they [change anything outside the folder](#changes-outside-the-folder). SessionsAI can't know which commands do that, so **Add Agents to a Repo…** asks: "Which commands change something outside this folder?" Type them with commas between them, or leave the box empty. Their rules are then in the same offer as [the others](#the-rules-that-ask), and so is [the hook](#the-hook-for-github-copilot-cli) that has Copilot CLI ask before them. Nothing is added before you click.

Name the part that makes the change too, if there is one:

| You type | The rules, for Bash and the same for PowerShell | Claude Code asks before |
|---|---|---|
| `kubectl apply` | `Bash(*kubectl* apply *)` and `Bash(*kubectl* apply)` | a command with the name and, after it, the word `apply` |
| `psql` | `Bash(*psql*)` | every command with the name in it: reads too, and also where it is part of another word or of a folder's path |

- **The `*` in front** has a rule find the name anywhere in a command, such as behind a path or inside `sh -c "…"`. So it can also ask where the words are only mentioned, as in a commit message.
- **What you don't name isn't asked about.** With only `kubectl apply` named, `kubectl delete` runs without a question from these rules. Name each one: `kubectl apply, kubectl delete`.
- **For a database client**, name the client alone. The change is in the SQL, and a rule for `psql delete` would miss `DELETE` in capitals.
- **For a script**, give its file name without its folder and without what runs it: `desk.mjs delete`, not `node desk.mjs delete` or `node tools/desk.mjs delete`, which are refused. The rule then finds it behind any path. A script named after an option or a further word, as in `powershell -File deploy.ps1`, `node --inspect desk.mjs` or `deno run desk.ts`, is accepted, but its rule misses the script behind a path, so name the script alone there too. SessionsAI knows a script by its ending. So it also accepts `node tools/desk delete` and `bash /opt/deploy`, whose rules miss the script behind any other path. Name such a script alone: `desk delete`, or `deploy`.
- **For an option that starts with a slash**, as in `schtasks /delete`, type one slash. Git Bash turns `/delete` into a folder's path before a Windows program gets it, so the form that works there is `//delete`. SessionsAI adds two more rules for Bash that match it.
- **A backslash in a further word** is fine: the rules for `reg delete HKLM\Software\x` also match it in quotes and, in Bash, with each backslash doubled outside single quotes. Only a `\` at the very end, as in `del C:\temp\`, is refused, because the rule would miss the command when nothing follows it. Leave that word out.
- **Type capitals as the command has them.** A rule for Bash tells them apart, so `Kubectl` would miss `kubectl`. A `.exe` or `.cmd` at the end of the name is left out of the rule, which matches the command with it and without.
- **Put no server name or password in the box.** The rules go in a file that others may get.
- **Some names are refused alone**, because they would ask about almost everything: `git`, `node`, `python`, `python3.12`, `bash` and the like, and names of one or two letters. With a second word that isn't a script's file name they are fine, such as `az vm delete`. A path is refused as the command's name, and so is a script's path in any later word, going by the script's ending. An option such as `/delete` is fine, and so is `deployment/web`. Also refused are brackets, quotes, `*` and most other signs.

**You are asked twice for a change:** once by the agent, in the conversation, and once by Claude Code when the command runs.

**What these rules don't stop.** They help against a slip, and an agent can still make a change without a question:

- with a script file, or `npm run` with the command in `package.json`
- with a script fed to a shell as a here-document (`bash <<EOF`)
- through another program, or an MCP server, that can reach the same system
- in PowerShell with `Start-Process`, or with the subcommand in a variable or its arguments in a list, if you named the subcommand; in Bash, with the command's name in capitals

What does stop a change is a login that can only read.

**To name another command later**, run Add Agents again. The box comes if all three agent files still say to ask first in the words SessionsAI wrote. If you or Claude changed those, or for pull requests, where this isn't asked, add the rules to the settings file yourself. Write them as in the table above, all of them for Bash and for PowerShell: for `npm run release`, those are `Bash(*npm* run release *)`, `Bash(*npm* run release)` and the same two for PowerShell. Then run Add Agents again, and it offers to add the command to [Copilot CLI's hook](#the-hook-for-github-copilot-cli). Don't change the hook's file by hand. If you left changes to Claude Code's permission mode, SessionsAI adds no such rules, since they ask in every mode and would undo that choice.

## Adding another project

One agent vault can hold several projects, each with agents in a repo or folder of its own. **SessionsAI: Add a Project to the Agent Vault…** makes one, and then asks about its agents. It is in the Command Palette and in the Agent Vault view's **…** menu, both once a vault folder is set. **New project for this folder…** in [Add Agents to a Repo…](#adding-agents-to-a-repo) does the same from step 2 on, for the folder you picked there.

1. **Pick the folder** of the project's work. The folders open in this window come first, starting with those no project uses. **Choose a folder…** takes any other. **No folder yet** makes only the project.
2. **Name the project.** The box starts with the folder's name.
3. **Give it a key** of 2 to 10 letters and digits, such as `SHOP`. As you type, the box says if a project has that key already, also an archived one.
4. **Check what will be made, and click Add Project.** Nothing is written before that. It adds the project to the vault, and saves its folder in `claudeSessions.agentVault.projects`, so [Start a Worker](#starting-a-worker-on-an-item) no longer asks for it.
5. **Answer the questions about its agents**, as in [Adding agents to a repo](#adding-agents-to-a-repo). The project and the folder are answered already. **Add** here also saves the new worker for the project, so there is no **Use for … Workers** to click.

You can leave step 5. The project stays, and the message that follows has **Add Agents…** to go on. You can also run **SessionsAI: Add Agents to a Repo…** later and pick the folder, which is the project's by then.

**Then plan its work:** [start a new Claude Code session](continuing-sessions.md#start-a-new-session) in the folder and pick the `orchestrator` agent. It needs the vault too, so [turn that on](#turning-it-on) first.

**If the folder is another project's**, SessionsAI says whose. That is so if the folder is saved for a project, or if the agents in it work on one. One folder can hold the agents of one project. **Pick Another Folder**, or **Go On Without a Folder** to make the project without agents. The folder isn't saved for the new project then, so Start a Worker asks for one.

**If the folder has agent files already**, they stay as they are. If they name a project your vault doesn't have, the key starts as that one. With any other key, no agents are added, since the folder would have agents of two projects. Rename those files so that they no longer end in `.md`, then run Add Agents to a Repo….

### If a repo got another project's agents

The project's key is written in the agents' files, so they keep working on that project. Adding agents again doesn't change that, because files that are already there stay as they are. To put it right:

1. **Delete `worker.md`, `reviewer.md` and `orchestrator.md`** from the repo's `.claude/agents/` folder. First copy anything you changed in them. Delete all three: one that you leave still works on the other project.
2. **Check where the other project's workers start.** If you clicked **Use for … Workers** or **Move …'s Workers Here…** for it in this repo, they start here now, and **Add a Project to the Agent Vault…** says that this folder is that project's. To move them back, run **SessionsAI: Add Agents to a Repo…** and pick the project's own repo. If it says that the project's folder is another one, click **Go On for …**. Then click **Move …'s Workers Here…** in the message at the end, and **Move Here**. That button is there only if the repo's `worker.md` holds an agent named `worker`.

   The other way is to correct its entry in `claudeSessions.agentVault.projects`, in your user settings. Do that if its workers used an agent of another name, or take the entry out if the project has no folder of its own. The click set its `folder`, set `agent` to `worker`, and added or took out `"worktree": false`. So put your own agent's name back if its workers used another, and have `"worktree": false` there only if the project's work is done [in the folder itself](#how-work-is-done-in-the-folder):

   ```json
   "claudeSessions.agentVault.projects": {
     "APP": { "folder": "C:/code/app", "agent": "worker" }
   }
   ```

3. **Add the right agents.** Run **SessionsAI: Add Agents to a Repo…** and pick this repo. If it asks whose agents these are, pick this repo's project, or **New project for this folder…** if the vault doesn't have it yet. If the message at the end has **Use for … Workers** or **Move …'s Workers Here…**, click it.
4. **Commit the new files before you start a worker**, if Git has the agents and the new project's workers get [a worktree of their own](#starting-a-worker-on-an-item). The worktree is made from the commit, and would get the old ones.

## Turning it on

1. Set `claudeSessions.agentVault.folder` to your agent vault's folder: the one with `PROTOCOL.md` at its root. If you have none, [create one](#getting-started-creating-an-agent-vault).
2. Turn on `claudeSessions.agentVault.giveToSessions`.

The switch covers both tools: turning it on gives the server to the Claude Code sessions and the Copilot CLI sessions SessionsAI starts.

From then on, every Claude Code process SessionsAI starts gets the server:

- **Chat here**, for every message's process, including after a model or mode change and after a rewind. **Keep prompt cache warm** gives its refreshes the server too, so they warm the same cache as the chat.
- **Resume**, **Continue in terminal**, **Send** to a terminal, **Continue in New Session** in a terminal, and **New Claude Code Session**.

And so does every Copilot CLI process SessionsAI starts:

- **Chat here**, whether the tab runs one long-lived Copilot CLI process or a process for each message.
- **Resume**, **Continue in terminal**, **Send** to a terminal, and **Continue in New Session** in Copilot CLI.

This was tested with Copilot CLI 1.0.123. SessionsAI gives Copilot CLI the server with its `--additional-mcp-config` option, and names a new session with `--session-id`, and it does not check your Copilot CLI's version first. An older Copilot CLI without those options fails to start once the switch is on: update Copilot CLI, or turn the switch off.

Sessions you continue in the Claude Code extension's own chat, or in VS Code Chat, do not get it.

## The vault's rules

If the vault has a `PROTOCOL.md`, every session given the server is told to read it before it first writes to the vault. Sessions not given the server are told nothing, and neither is a session given a vault with no `PROTOCOL.md`. One exception: a `copilot` you type later in a terminal that SessionsAI opened with the server is told as well, though it doesn't have the server.

- **Claude Code** gets the file's full path from the vault server, which also says that its `vault_get_protocol` tool returns the same text if Claude can't read the file. Claude may go either way, and may call the tool without trying the file first.
  - **Reading the file.** It is usually outside the session's folder, so in **Ask me** and **Accept edits** Claude asks before it reads it. In **Plan** and **Auto** it reads it without asking, and with **Decline prompts** the read is refused unless your Claude Code settings allow it.
  - **Calling the tool.** In **Ask me**, Claude asks before it calls `vault_get_protocol`, as it does for the vault's other tools, unless your Claude Code settings allow it.
- **Copilot CLI** is told to get the text from the vault server, with its `vault_get_protocol` tool, since in most of Chat here's permission modes Copilot can't read a file outside the session's folder. In Chat here it can use the server's tools, this one included, in **Ask me**, where a card asks you first, and in **Allow all tools**.

For Copilot CLI, SessionsAI writes a short instructions file in its own storage and adds that folder to the `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` variable of the processes it gives the server. If you set that variable yourself, in your environment or in VS Code's `terminal.integrated.env` settings, your folders stay and come first. A shell profile that sets it replaces SessionsAI's value in a terminal, so the session isn't told there.

A Claude Code session that already used the vault before it could be told may not hear of the rules until its conversation is compacted. Start a new session if it matters. A Copilot CLI session is told the next time SessionsAI starts it.

## What it replaces

For the processes SessionsAI starts, the bundled server **replaces any `agent-vault` server in your own Claude Code or Copilot CLI config**, whichever scope it is in, without a warning. Your other MCP servers stay as they are. Sessions you start yourself keep your own config, and so does a command you copy with **Copy Resume Command**: it runs with whatever your config says.

The bundled server may be a different version from a copy of the vault you run yourself. **Session details** has an **Agent vault** section for a session SessionsAI started with the server, naming the server's version and build, the vault folder, and when SessionsAI last started the session with it. If Claude Code or Copilot CLI reported the server as anything but connected in a Chat here chat, the section says so.

## When it is not given

SessionsAI checks the folder before every start. If it is not given the server, your own `agent-vault` entry, if you have one, applies as usual, and SessionsAI says why once in each window:

- The folder setting is empty, is not an absolute path, or names a folder that does not exist.
- The folder is not a vault: it has no `items` folder.
- The vault has no `PROTOCOL.md`, so it may be your personal vault rather than an agent vault. SessionsAI asks before it gives such a vault to sessions. **Use It** gives it, and is remembered for that folder. **Not Now** gives nothing, and the next start asks again. So does setting a different folder, or turning `giveToSessions` off and on. **Cancel** gives nothing either, and you are not asked again until you reload the window. **Not Now** has the keyboard, so a key you are still typing can't give the vault away.
- The path of the server's config file, under VS Code's storage for SessionsAI, has a character a shell could act on. The file's path goes on the command line SessionsAI types into a terminal, and on Copilot CLI's command line, so such a path is never used.

**Keep prompt cache warm** never asks or warns: its refreshes get the server only when a chat start would get it without a question, and otherwise go without it. The reason is written to the **SessionsAI Chat** output channel.

## Turning it off

Turn off `claudeSessions.agentVault.giveToSessions`, or empty `claudeSessions.agentVault.folder`. The next process started gets no server. A Chat here chat that is already running keeps its own until its process ends; for Copilot CLI that can be when the tab closes, since one process may serve the whole tab.

Both settings can be set only in your user settings, not in a workspace's `.vscode/settings.json`, so a folder you open cannot point your sessions at another vault.

## The Agent Vault view

The **Agent Vault** view sits in the SessionsAI side bar under **Sessions**. It starts collapsed: click its title to open it. The first time you set a vault folder, SessionsAI opens the view for you, once, without moving the keyboard from where you are; if you collapse it again, it stays collapsed. It shows the vault in `claudeSessions.agentVault.folder`, whether or not `giveToSessions` is on, and it reads the vault only while it is open.

- **Ready** comes first: the items an agent could pick up next, in the order agents take them. These are the same items the vault server's `vault_ready` lists. The view's title shows how many there are, such as "3 ready".
- Below Ready, the items are grouped by status: **In Progress**, **In Review**, **Blocked** and **To Do**. **Done** and **Disregard** start collapsed. Within a group, items are in project order, then in the order they were ranked on the board.
- Each item has two lines. The first has its type icon and its summary. The second has its key, its priority and who it is assigned to, by role, such as `ext-worker`. An item that waits on other items that are still open also shows **waiting on N** there.
- In a narrow side bar, the second line gets shorter: **waiting on N** becomes an icon and the number, the priority becomes its icon, and a long role is cut short or left out. Hover over the summary for all of it: the whole summary, the type and priority, the assignee's full name, and each item it waits on with its status.
- Type in the filter box to show only the items whose key, summary, assignee, labels or category contain every word you type. **Esc** clears it. With more than one project, chips under the box show one project or several, as the source chips in **Sessions** do. Items in archived projects are not shown.
- The view follows the vault as agents write to it, so you don't need to refresh it. An update keeps your place: the row you were on keeps the keyboard focus, even when it moves to another group, and the list doesn't jump. A row's **▷** button keeps it too, for as long as the item is ready. When you come back to the view from an item's panel, the focus is back on the row you opened.
- Click a row, or press **Enter** on it, to open the item in its own panel (see below). The arrow keys move between rows, **Page Up** and **Page Down** move a page at a time, and **Home** and **End** go to the first and last. **Left** and **Right** close and open a group.
- Right-click a row to change its item without opening it (see [Changing an item from its row or card](#changing-an-item-from-its-row-or-card)).
- The table icon in the view's title opens the whole vault in an editor tab (see [The vault in an editor tab](#the-vault-in-an-editor-tab)).

If no folder is set, the view offers **Pick Vault Folder…**, which opens a folder picker and saves the folder you choose in your user settings, and **Open Setting**, to type the path instead. If the folder isn't a vault, the view says why and offers **Open Setting**. If the vault could not be opened, it shows the error with **Retry**. If some files in the vault could not be read, a line at the top says how many.

## The vault in an editor tab

To see every item of the vault in one wide list, click the table icon in the **Agent Vault** view's title, or run **SessionsAI: Open Agent Vault in an Editor Tab** from the Command Palette. Both show once a vault folder is set. VS Code shows a view's title icons only while the view is open, so with the view collapsed, use the command. There is one such tab in a window: opening it again brings it to the front.

The tab opens as a list. **List** and **Cards** at its top change between that and [the items as cards](#the-items-as-cards).

Each group of items sits in a box, and its heading stays in view while you scroll the items in it. The columns are **Key**, **Type**, **Summary**, **Status**, **Priority**, **Due**, **Assignee**, **Category** and **Updated**, which says how long ago the item last changed. An open item whose due date has passed is overdue: its date is red, with a warning icon. A done or disregarded item never is. An item that waits on others has the **waiting on N** chip after its summary, and a ready item has **Start a Worker** at the end of its row.

- **Sort:** click a column's heading to sort by it, click it again to sort the other way, and a third time to go back to the vault's own order. **Updated** starts with the newest, and **Due** with the earliest date. **Type**, **Status** and **Priority** sort in their usual order, such as highest to lowest, not alphabetically. Items with nothing in the column come last, whichever way you sort.
- **Group by:** the tab opens grouped by **Status**, like the view. Sorting then works inside each group, and sorting by **Status** turns the groups around. **Parent** gives each parent a box: the parent is its heading, with the number of items under it, and those items follow. Items with no parent, or with nothing showing under them, are in a **No parent** box at the end. Sorting orders the boxes, and the items under one parent among themselves; **No parent** stays last. **None** is one plain list.
- **Done and disregarded items:** grouped by status, **Done** and **Disregard** start collapsed. Otherwise these items are hidden until you click **Show done and disregarded**. Their summaries are in a quieter colour, and a disregarded one is struck through. If a filter also matches hidden ones, a line says how many, with **Show**.
- **Filter:** the filter box and the project chips work as they do in the view, and the tab has [more filters](#filtering-by-type-reporter-and-start-date). Grouped by **Parent**, an item that shows keeps the parents above it. A parent that doesn't match the filter, or is done while done items are hidden, says **shown as parent**: it shows for the items under it and isn't counted.
- **Open an item:** click its row, or press **Enter** on it. The arrow keys, **Home**, **End**, **Page Up** and **Page Down** move between rows. **Left** and **Right** close and open a group, a parent or **No parent**, and **Tab** goes from a ready row to its **Start a Worker** button.
- **Change an item:** right-click its row. See [Changing an item from its row or card](#changing-an-item-from-its-row-or-card).

In a narrow tab, Type, Status and Priority show only their icons, and Assignee only the role. Hover over one for its name. In a very narrow tab the list scrolls sideways.

The tab follows the vault as agents write to it and keeps your place, sort and filter. It reads the vault only while it is showing. When you come back to it from another tab, it shows the rows it had, with "Updating…", until it has read the vault again. Closing the tab forgets the sort, grouping and filters. If there is no vault to show, the tab says why, with the same buttons as the view.

### Filtering by type, reporter and start date

The vault's editor tab has these filters beside the project chips, for the list and the cards alike:

- **Type:** click **Epic**, **Story**, **Task**, **Bug** or **Subtask** to show only that type, and another to show it too. Click one again to stop showing it. With none chosen, every type shows. Only the types your vault has are offered.
- **Reporter:** pick a name to show only what that person or agent asked for. Names that differ only in capital letters count as one. The list isn't there if no item has a reporter.
- **Hide later:** hides items in **To Do** whose start date is after today. They come back by themselves on that day. An item that is already in progress, in review or blocked still shows, whatever its start date.

An item has to match every filter you set, the text and the projects included. While any is on, the count reads like "3 of 40 items", with **Clear Filters** beside it to clear them all. If nothing matches, the tab says the filters are why. If the last item of a type or reporter you chose goes from the vault, that choice is dropped.

### The items as cards

Click **Cards** at the top of the vault's editor tab to see the items as cards, in one column per status: **To Do**, **In Progress**, **In Review**, **Blocked**, **Done** and **Disregard**. The columns and the order of the cards in them are the same as on the vault app's board.

A card shows the item's key, type, priority, summary, assignee, due date and labels, and the **waiting on N** chip if it waits on others. If the item is under another one, a line below the summary names that parent, also while a filter hides the parent or it is done. Hover over the line for the parent's full summary and its status. For a parent that the tab doesn't have, the line gives its key and the reason: **not in the vault** if it was deleted, **in an archived project**, or **its file can't be read** if the file is there but can't be opened or has an error in it. An overdue item's date has a warning icon, as in the list. A card names two labels; hover over the **+N** after them for the rest. A ready item's card has a green edge, a **Ready** chip and the **▷** button, which starts a worker on it.

- **Columns:** **Done** and **Disregard** start collapsed, showing how many items they hold. Click a column's heading to open or collapse it. The list's groups are not affected.
- **Lane per project:** with more than one project, this button gives each project's cards a lane of their own, under the project's name. A collapsed column then says in each lane how many items it holds there.
- **Filter:** the filters are the list's own, and keep what you chose when you change between the two. Each column's number counts the items that match.
- **Open an item:** click its card, or press **Enter** on it. **Up** and **Down** move through a column, up to its heading, where **Enter** opens or collapses the column. **Left** and **Right** go to the column beside it: to the card level with yours, or to the heading if there is no card there. **Home**, **End**, **Page Up** and **Page Down** move within the column, and **Tab** goes from a ready card to its **▷** button.
- **Change an item:** right-click its card. See [Changing an item from its row or card](#changing-an-item-from-its-row-or-card).
- **Change its status:** drag its card to another column. See [Dragging a card to another column](#dragging-a-card-to-another-column).
- **Rank it:** drag its card up or down in its column, or press **Alt+Up** or **Alt+Down** on it. See [Ranking a card in its column](#ranking-a-card-in-its-column).

In a narrow tab the columns keep their width and scroll sideways.

When an agent changes an item, its card moves to its new column and the cards stay scrolled where you left them. The card you were on keeps the keyboard focus. Changing between **List** and **Cards**, filtering, or changing the lanes brings that card back into view.

### Dragging a card to another column

Drag a card to another column to change its item's status:

- The column a drop would go to is outlined. The columns the vault's workflow doesn't allow from the item's status are dimmed and take no drop. With a lane per project, so are the other projects' lanes.
- A column's heading takes a drop too, which is how you drop on a collapsed column.
- To reach a column or heading that is out of view, hold the card near an edge of the cards and they scroll. They stop if you hold it still for a moment, and go on when you move it. The mouse wheel works as well.
- Press **Escape** to cancel, or let go anywhere else. Nothing is changed.

The card moves at once, faded and marked **Saving…** until the vault has the new status. If you drop it on a collapsed column, it stays where it was until then. You can drag other cards meanwhile. If saving takes more than five seconds, a notification says so. If the change can't be saved, the card goes back and a warning says why.

Agents' changes that arrive while you drag show once you let go. If an agent changed the status of the very item you are dragging, nothing is written over it: the card goes to the agent's status, and a warning says so.

From the keyboard, change the status with **Change Status…** in the card's menu.

### Ranking a card in its column

You can put the cards of a column in the order you want. It is the same order as on the vault app's board.

- **By dragging:** drag a card up or down in its column. A line between two cards shows where it will go: below the card you hold it over when you drag down, and above it when you drag up. Below the last card is the end of the column. Press **Escape** to cancel.
- **From the keyboard:** press **Alt+Up** or **Alt+Down** on a card to move it one place. To move it further, keep **Alt** down and press the arrow again. The move is saved when you let go of **Alt**, or a second after the last press. To undo it before that, press the other arrow. If you leave for another tab with **Alt** still down, the move can be lost and the card stays where it was.

Each project has its own order. With several projects in one column, a card moves among the cards of its own project, and the line shows beside the nearest of those. With a filter on, the card goes right next to the card you see, so hidden cards can end up on its other side.

The order is for you and the vault app's board. Agents don't follow it: they pick ready items by due date, then priority, then key. To have an item picked sooner, change its priority.

The card is marked **Saving…** until the vault has its new place. The first time you rank a card far down a long column, the cards above it get a rank too, so saving takes longer: several seconds with hundreds of cards, which is most likely in **Done**. Agents that change the vault meanwhile wait for it. After that, ranking there is quick.

If the card, or the one it was to go next to, has left the column by the time you let go, nothing is changed and a warning says which one moved. If another program changes the card's status at the very moment it is saved, that status is kept and a warning says so.

### Changing an item from its row or card

In the **Agent Vault** view and in the vault's editor tab, right-click a row or card to change its item without opening it:

- **Open Item** opens the item's panel, as a click does.
- **Change Status…** offers the moves the vault's workflow allows from the item's status.
- **Change Priority…**, **Assign…** and **Labels…** open the same lists as in the item's panel, and work as [Editing an item](#editing-an-item) describes.

From the keyboard, press **Shift+F10** or the **Menu** key on a row or card.

The row or card shows the new value once it is saved, and keeps the keyboard focus if it moves to another group or column. If it no longer shows, because it went into a collapsed **Done** or no longer matches the filter, the focus goes to the next one in its group or column. With none left there, it goes to the group's heading. If nothing matches the filter any more, it goes to the filter box.

In the **Agent Vault** view, a ready item has a row in **Ready** and one in its status group. The focus stays in the section you opened the menu in, if the item is still there. Otherwise it goes to the item's row in its status group.

**Escape** in a list or box opened from the view closes it and brings the focus back to the row. SessionsAI has a key binding of its own for this, which you can see under **Escape** in VS Code's Keyboard Shortcuts. It applies only while such a list or box is open. If you click somewhere else instead, the focus stays where you clicked.

If the change can't be saved, a warning says why and the item stays as it was.

## The item panel

Each vault item opens in an editor tab of its own, for reading and reviewing. Open one by clicking a row in the **Agent Vault** view or [the vault's editor tab](#the-vault-in-an-editor-tab), or [search for it](#finding-an-item). If the item's panel is already open, its tab comes to the front.

From top to bottom, the panel shows:

- **The type and key, then the summary.** Hover over the key to see when the item was created and last changed.
- **The fields**, each with its name: status, priority, assignee, reporter, category, estimate, start and due dates, how often it repeats, when it was last updated, parent and labels. A field the item doesn't have is left out. Those you can change have a pencil or a button. Click the parent to open it.
- **The latest HANDOFF**, pinned above the sections, with its author and time. A HANDOFF is a comment whose first line is exactly `HANDOFF`, the same rule the vault server uses.
- **Description**, rendered as Markdown. Images are shown as links, not loaded.
- **Depends on** and **Needed by**: the items this one waits on, and the items that wait on it, each with its status. A dependency says **Met** when it is done or disregarded, and **Waiting** until then. A key that names no item says so.
- **Children** and **Linked from**: the item's subtasks, and other items that link to it.
- **Links**, each with its kind, such as **Web**, **File** or **Item**.
- **Sessions**: [the sessions that worked on the item](#sessions-and-items), and **Attachments**.
- **Comments**, oldest first, as [a timeline](#the-comments-timeline).
- **History**, closed until you click its title: [what changed, and when](#an-items-history).

Click any related item to open its panel. Click a section's title to collapse it. Links open this way:

- A web link opens in your browser. Only `http`, `https` and `mailto` links open, the same ones the vault's own app opens. A link inside the description or a comment follows the same rule.
- A file link opens the file in an editor tab, and a folder link shows the folder in your system's file manager. A path that isn't absolute, a network path, or a path with a colon anywhere but after its drive letter is refused, and so is a file the vault treats as a program (such as `.exe`, `.bat`, `.ps1` or `.js`). A refused link shows a message saying why.
- An item link opens that item's panel.
- A note is shown as text. An Outlook link shows its id with a copy button.

The panel follows the item as agents write to it. If the item is deleted or moved to another project, the panel says it is no longer in the vault. The panel reads the vault only while its tab is showing.

### The comments' timeline

The comments run down a line, oldest first, with a divider before each new day. Each one opens with who wrote it and what it is, such as **reviewer asked for changes**, and its time. Hover over the time for the full date.

- **Who:** each role has its own mark: the orchestrator, the reviewer, the release manager, workers and the user. Any other role shows its first letter on grey. The branch in a name such as `ext-worker@my-branch` is on a line of its own. When one role wrote from more than one branch, each branch gets a number on its mark.
- **What:** a comment's first line decides. It can say that someone handed off, wrote a plan, approved the plan, asked for changes, reviewed it as ready, released it, or recorded what the user said. A review of the plan says so: **reviewed the plan as ready** or **asked for changes to the plan**. It has to say so in one of the usual ways, such as `REVIEW: approve` or `PLAN: approved with changes`. With any other wording, such as `REVIEW: approve, needs one fix`, the comment says **commented**.
- **HANDOFFs** have a tag. The latest one is framed, as well as pinned at the top of the panel. Earlier ones say **HANDOFF (earlier)**.
- **In a row:** when the same author writes several comments in a row, the name shows once, and each comment keeps its own time and what it is. A new day starts with the name again.
- **Long comments** show only their start. Click **Show the whole comment** to open one, and **Show less** at its end to fold it again. The HANDOFF pinned at the top is always shown in full.
- **One role at a time:** when more than one role has commented, the buttons above the comments show **Everyone** or only one role, each with its number of comments. When you add a comment of your own while another role is chosen, the panel goes back to **Everyone**, so you can see it.

The comments you opened and the role you chose stay as they are while agents write to the item and when you switch to another tab and back.

The box for [your own comment](#editing-an-item) is at the end of the line.

### An item's history

Click **History** at the bottom of the panel to see how the item has changed, newest change first. Each entry says when the change was made and what it changed, such as `Status: To do → In progress`. Long values are shortened, and an edited description shows only how many lines were added and removed.

- **Show Older Changes** adds 25 more, up to the latest 100.
- A new change appears at the top while the section is open, and what you were reading stays where it is.
- An added comment names its author. Other changes don't say who made them, because the vault doesn't record it.

The history comes from the vault's Git repository. If the vault isn't in one, or that repository ignores its folder, the section says that no history is kept. If the history can't be read, it says why and offers **Try Again**.

## Finding an item

To find any item of the vault from anywhere in VS Code, run **SessionsAI: Open Agent Vault Item…** from the Command Palette. The command shows once a vault folder is set, and works with no vault view open. Type to narrow the list, and press **Enter** or click a row to open that item's panel.

- **By words:** an item shows if every word you type is in its key or its summary, in any order and any case. Descriptions and comments aren't searched.
- **By key:** type a full key, such as `sa-123`, and that item comes first.
- **Order:** open items come before done and disregarded ones. In each, keys that start with what you typed come first, then the items changed most recently.
- **Archived projects:** their items are left out, as in the vault's views. Type an item's full key to open one anyway. Its row says **archived project**.

Each row shows the item's key and summary, and under them its status and project.

If no vault view is open, the vault has to be read first, which can take a few seconds in a large one. You can type meanwhile. If you press **Enter** on a full key, the item opens as soon as the vault has been read. Later in the same window, the list starts with the items it last had while the vault is read again.

To open the search with a key of your own, choose one for **SessionsAI: Open Agent Vault Item…** in VS Code's **Keyboard Shortcuts** editor. It has none by default.

## Editing an item

You can change an item from its panel, and its status, priority, assignee and labels also [from its row or card](#changing-an-item-from-its-row-or-card). Each change is written to the vault straight away, the same way an agent's change is, and the item's other fields are left as they are.

- **Status:** click the status. The list offers only the moves the vault's workflow allows from the item's current status. For example, a to-do item can't go straight to In review.
- **Priority:** click the priority and pick one.
- **Assignee:** click the assignee, or **Assign…** when there is none. Pick **Unassigned**, a name already used in the vault, or **Someone else…** to type one. Replacing an assignee asks first, since an agent finds its work by its own name.
- **Labels:** click a label, or **Labels…** / **Add label…**. Tick the labels the item should have, and tick **New label…** to type one. A label has at most 60 characters and no comma.
- **Summary:** double-click it, or click the pencil beside it. **Enter** saves, **Escape** cancels.
- **Description:** click **Edit** beside the Description section's title. You edit it as [formatted text or as Markdown](#editing-a-description). **Save** (or **Ctrl+Enter**) writes it, and **Cancel** leaves it as it was.
- **Comment:** type in the box at the end of the Comments section and click **Comment as user** (or press **Ctrl+Enter**). A comment can't be edited or removed afterwards, by you or by an agent. While it is being added, the box is locked and says so, also when you switch to another tab and back. If it can't be added, your text stays in the box.

Text you haven't saved or sent [is kept](#text-you-havent-saved-or-sent) when you close the tab.

If the vault refuses a change, the panel shows the vault's reason.

When a list or question closes, the keyboard is back on the field you opened it from, or in the text you were typing. If you removed the label you opened the list from, it goes to **Labels…** or **Add label…**.

### Editing a description

A description is Markdown in the item's file, and there are two editors for it. The button at the right, **Markdown** or **Formatted**, goes over to the other one and takes your text along. The panels remember the one you last chose, for every item.

**The formatted editor** shows the text as the panel does. Use the buttons above it, or these keys (**Cmd** and **Option** instead of **Ctrl** and **Alt** on macOS):

| Format | Key |
|---|---|
| Bold, italic, inline code | **Ctrl+B**, **Ctrl+I**, **Ctrl+E** |
| Link | **Ctrl+K** |
| Heading 1 to 6, plain text | **Ctrl+Alt+1** to **6**, **Ctrl+Alt+0** |
| Bulleted list, numbered list | **Ctrl+Shift+8**, **Ctrl+Shift+7** |
| Quote | **Ctrl+Shift+B** |
| Code block | **Ctrl+Alt+C** |

- While you type in this editor, these keys are the editor's, not VS Code's: **Ctrl+B** makes text bold and doesn't close the side bar.
- For a link, select its text first, or select nothing to use the address as the text. The address has to be `http`, `https` or `mailto`. A pasted link with any other address comes in as plain text; one the description already has keeps its address. A click on a link puts the cursor in it. Links open from the panel once you have saved.
- Text is bold, italic or a link, one at a time, and lists have one level.
- Only the lines you change are changed in the file. Blank lines elsewhere stay as they were.
- Characters that mean something in Markdown keep that meaning: `*word*` you typed is italic once it is saved.

**The Markdown editor** has the text itself, with a preview under it.

Some descriptions only open as Markdown, because the formatted editor would change them or can't show them: those with a nested list, a table or a horizontal rule, for example. The panel then names the first line that is in the way. Change it, and **Formatted** opens the text.

### Text you haven't saved or sent

A summary, description or comment you were typing is still there when you close the item's tab or reload the window, and open the item again. It shows only for that item in that vault, not for an item with the same key in another vault.

- **Where it is kept:** on this computer, in VS Code's storage for SessionsAI. It isn't written to the vault or to Git, so agents can't see it there.
- **How long:** until you save or send it, or throw it away. To throw it away, click **Cancel** under the summary or description, or empty the comment box.
- **If the item changed meanwhile:** your text comes back all the same, with the description or summary treated as [any other draft](#when-an-agent-changes-the-item-at-the-same-time). **Save** asks before it overwrites newer text.
- **If the item was deleted:** its text is kept, but you can't see it unless the item comes back.
- **If you close the tab while a comment is being added:** it is still added, once. Open the item again and the box says so until it is done. If the window was reloaded meanwhile, SessionsAI may not know whether the comment was added. It then says so and keeps your text, so look at the comments before you send it again.
- **If you close the tab, or switch to another, while a summary or description is being saved:** it is still saved. When you come back the editor is closed, or still open with what you typed after **Save**. If the save failed, your text is there with the reason.
- **With the same item open in two windows:** the text you typed last is the one kept.

### When an agent changes the item at the same time

The vault belongs to the agents, and they may write to an item while you edit it. The panel tries not to overwrite their changes by accident:

- If the item's status changes while the status list is open, nothing is written, and the list opens again with the moves from the new status.
- If the priority or assignee changes while you choose, you are asked before it is replaced. **Leave It** keeps the newer value.
- If the summary or description changes while you edit it, your draft stays, and the new text on disk is shown under the editor. **Save** then asks before it overwrites the new text: **Keep Draft** writes nothing and leaves your draft open, and **Overwrite** replaces the new text with yours. **Keep Draft** has the keyboard, so a key you are still typing can't overwrite anything. If you changed nothing yourself, **Save** writes nothing.
- If the priority, assignee, summary or description changes once more while its question is open, you are asked again.
- An agent's change arriving while you type never clears what you have typed. A draft also survives switching to another tab and back.
- If you type on while your summary or description is still being saved, the editor stays open with all of your text, and says that the last part is not saved yet. **Save** again to add it.

If the vault folder setting changes while one of these lists or questions is open, the edit is refused and a warning says so. Nothing is written to either vault.

Text you are typing stays in the panel when the folder setting changes, and the new vault can have an item with the same key. A line under the box then says which vault you started the text in. **Save** or **Comment** asks before it writes the text to the item in the new vault. **Keep Draft** (**Keep Text** for a comment) writes nothing and keeps your text, so you can copy it or set the folder back.

Writes to the vault take turns. While an agent is writing, your change waits for it to finish. If that takes more than a second, a notification says the change is still being saved. If the vault stays busy for 30 seconds, nothing is written and the panel says why, with what to do if nothing is writing. A program that stopped in the middle of a write holds your change up for 15 seconds at most.

One risk remains. If an agent changes the same field at almost the same moment as you, the later change is the one kept. An agent using a vault server older than todo-vault 0.12.0 doesn't take turns, so it can also undo your change to a different field. After editing an item an agent is busy with, check that both changes are there.

### Who your comments are signed as

Agents read a comment's author to tell who wrote it, so the panel signs yours with the name in `claudeSessions.agentVault.commentAuthor`, which is `user` unless you change it. The button says the name it will use. The name can't be `me`, since that names nobody, and it can't be empty. With either one, the panel adds no comment and offers **Open Setting**. The setting only counts in your user settings, so a repo's own settings can't sign your comments as someone else.

Comments only add to an item, so an agent writing to it at the same time can't conflict with yours. A comment whose first line is exactly `HANDOFF` counts as a HANDOFF, as it does when an agent writes one.

## Starting a worker on an item

A ready item can be handed to a new Claude Code session that claims it and works it, the way an orchestrator agent starts its workers. Start one from any of these:

- the **▷** button on a ready item's row in the **Agent Vault** view. With the keyboard, move to the row and press **Tab**. The button is on every ready item, in **Ready** and in its status group;
- **Start a Worker** in a ready item's panel, under its fields;
- **SessionsAI: Start a Worker on Vault Item…** from the Command Palette, which lists the ready items to pick from. It shows once a vault folder is set.

Only ready items have the button. When you start a worker, SessionsAI reads the item from the vault again first. If an agent has claimed it since, or it is no longer ready, nothing starts, and a message says why, naming whoever holds it. The same goes if you switched to another vault folder after the item was shown. If you started a worker on the same item less than 15 minutes ago and nobody has claimed it yet, SessionsAI asks before it starts a second one: **Start Another** goes ahead.

The first button of each question below, and of that one, is **Don't Start**. It starts nothing and changes nothing, as with Cancel, so a key you were still typing can't start a worker.

**Plan usage.** A worker can use a large share of your plan's usage window, so SessionsAI checks the figures from the transcript's **Plan usage** line first. If you have used 85% or more of the 5-hour window, or 97% or more of the weekly one, it asks before it goes on, showing each figure and when it resets: **Start Anyway** goes ahead. When the figures are more than five minutes old, SessionsAI checks them again first, as **Check now** does, with a progress note while it waits; that runs no prompt and uses no tokens. If they can't be read (an API key login, say, which has no plan windows), the worker starts and the SessionsAI output channel says why. The thresholds are `claudeSessions.agentVault.workerUsageWarnFiveHour` and `claudeSessions.agentVault.workerUsageWarnWeekly`; set one to `0` to never ask for that window. Per-model weekly windows aren't counted.

**The folder.** The worker runs in the repo the item's project works in. SessionsAI takes that from `claudeSessions.agentVault.projects`. A project that isn't in it, or whose folder is gone, is asked for: pick one of the workspace's folders, a folder that sessions on this project's items ran in, or **Choose a folder…**. Afterwards SessionsAI offers **Remember**, which saves the folder, and the agent, for that project.

**One worker at a time in a folder.** Two workers in one folder can write over each other's files. When a worker is about to start in the folder itself, not in a worktree of its own (below), and another one is still open there, SessionsAI asks first and names its item: **Start Another** goes ahead. A worker counts as open while its tab or terminal is, or while you continue its session here. It counts whichever project it works for. SessionsAI doesn't see workers in another VS Code window, a worker that an orchestrator agent started by itself, or any worker started before VS Code last restarted or reloaded, even if you continue its session. A worker in a terminal that wasn't given the [vault server](#turning-it-on) counts only while that terminal is open.

**The agent.** The session starts as a Claude Code agent (`claude --agent`), picked from the agents in that folder's `.claude/agents/` and your own `~/.claude/agents/`. The list starts on the agent saved for the project, or else on the only agent whose name ends in `worker`. Pick **Default (no agent)** to start with none: the session's first message then gives the full path of the vault's `PROTOCOL.md` and says to follow it. If the vault has no `PROTOCOL.md`, the message names no file. In a terminal on Windows, where `claude` can be a script, see [When `claude` is a script on Windows](continuing-sessions.md#when-claude-is-a-script-on-windows). A folder with no agents starts with no agent and no question; to add some, see [Adding agents to a repo](#adding-agents-to-a-repo).

**The first message** names the item: claim this item and no other, and stop without changing anything if it is already assigned. A worker that starts as an agent is told to follow its agent file to where that says to stop, such as an open pull request, a finished branch or finished work in the folder. One with no agent works the item through to **In review**, and is told to open a pull request first if that is how the repo works. In a project whose work is done [in the folder](#how-work-is-done-in-the-folder), it isn't told about pull requests.

**The vault server.** The worker claims the item through the agent vault MCP server. If `giveToSessions` is off, SessionsAI asks: **Turn It On and Start** turns the setting on, and **Start Anyway** leaves it off, for when your own Claude Code config has an `agent-vault` server.

**A worktree of its own.** A worker usually switches to a branch of its own, which would move your checkout off the branch you are on. So SessionsAI starts each worker in a new git worktree of the repo, under `.claude/worktrees/` in the repo, on the commit you have checked out, and the worker makes its branch there. When the work is finished, SessionsAI offers to remove the worktree (see [Removing a worker's worktree](#removing-a-workers-worktree)). Turn `claudeSessions.agentVault.workerWorktree` off to start workers in the repo's folder itself. For a folder that isn't a git repo, SessionsAI asks whether to start in the folder itself: **Start in the Folder Itself** goes ahead.

**No worktree.** A project with `"worktree": false` in `claudeSessions.agentVault.projects`, which **Add Agents to a Repo…** saves for work [in the folder](#how-work-is-done-in-the-folder), starts its workers in its folder, whatever `workerWorktree` says. The folder needs no Git, and nothing is asked about it. If that folder is gone and you pick another, `workerWorktree` decides again: add `"worktree": false` back to the entry if work is done in the new folder too. A worker in the folder itself is like any Claude Code session there. It uses the agents and the `.claude` settings in the folder as they are, committed or not, so what follows here about committed agents and settings that are passed on doesn't apply to it.

**Commit the repo's agents.** If the repo has agents committed in `.claude/agents/`, the worktree has its own copy of that folder, as of the commit you have checked out, and Claude Code uses only that copy. So a worker uses the committed version of its agent, not edits you haven't committed yet. If the agent you picked, or saved for the project, isn't in that copy, no worker starts: SessionsAI removes the new worktree, and a message names the agent and the file to commit first. A repo that keeps `.claude/` out of git has no such copy, so its workers use the agents in the repo's folder as they are. Your own agents in `~/.claude/agents/` need no commit.

Claude Code finds the repo's agents from the worktree, but it doesn't load the `.claude/settings.json` in the repo's folder there, nor, on Windows, its `.claude/settings.local.json`. SessionsAI reads both each time the worker's Claude Code starts and passes them in, so their hooks and permissions apply, except for what Claude Code wouldn't take from a repo's own files (below). It writes them, together, to a file in its own storage folder and gives Claude Code that file, so the settings never appear on a command line or in SessionsAI's logs. A `Read` or `Edit` rule whose path starts with one slash, such as `Read(/secrets/**)`, counts from the worktree's folder, unless the worktree is on a network path (`\\server\share`). A file stays while its worker's tab or terminal is open, and one that nothing has used for a day is removed. If you pick a folder that is itself a worktree, SessionsAI uses the repo's main checkout. A hook whose command uses a relative path, such as `node .claude/hooks/check.js`, runs from the worktree, where that path may not exist; SessionsAI says so when it starts the worker. Use an absolute path in such a hook.

**What isn't passed on.** A repo's settings files give a worker no more than they give a session in the repo itself:

- **The `auto` and `bypassPermissions` modes** (`permissions.defaultMode`). Claude Code doesn't take these from a repo. To start workers in one, set it in your own `~/.claude/settings.json`, or pick it as the mode for **Chat here**.
- **`permissions.allow` and `permissions.additionalDirectories` in `settings.json`**, and its approvals of MCP servers and plugin marketplaces, until you have trusted the repo in Claude Code. To trust it, run `claude` in the repo's folder once and accept its question; the next worker gets them. The ones in `settings.local.json` apply without that, except marketplaces, as long as Git doesn't track the file. If that file changes while the worker's tab is open, they are missing the next time its Claude Code starts, and are back the time after, once Git has been asked again. The same goes while a Git command, such as a pull, is changing the repo's files. `ask` and `deny` rules and hooks are always passed on.
- **Environment variables and sign-in helpers** (`env`, `apiKeyHelper`, `proxyAuthHelper` and the like) in `settings.json`, for a worker in a terminal, until you have trusted the repo. A few variables, such as `CLAUDE_CONFIG_DIR` or the ones that turn on telemetry, are never passed on.
- **Plugins that `settings.json` turns on.** If the file is committed, Claude Code turns them on in the worktree itself. If not, turn them on in `settings.local.json`.
- **Marketplace commands and headers.** A marketplace's `headersHelper` is never passed on, and of the `headers` of a plugin listed in the settings only those that sign in, such as `Authorization`. Add such a marketplace in your own `~/.claude/settings.json`.
- **Sandbox paths to ask about** (`sandbox.filesystem.ask`) are blocked in a worker, without a question.
- **Fast mode** (`fastMode: true`), since it costs more. For a worker in a terminal, turn it on in your own `~/.claude/settings.json` or with `/fast`. A worker in **Chat here** doesn't use fast mode. A repo's `fastMode: false` is passed on.
- **Values that can't undo a restriction**, such as `enableArtifact: true` or `disableRemoteControl: false`. In Claude Code, one file's `enableArtifact: false` holds whatever another file says, so a worker gets the `false` if either file has it. The same goes for `true` in `disableArtifact`, `disableClaudeAiConnectors`, `disableRemoteControl`, `disableWorkflows`, `isolatePeerMachines`, and `blockReadsOutsideWorkingDirectories` and `blockWritesOutsideWorkingDirectories` in `permissions`. If both files set a `maxEffortLevel`, the lower one counts.
- **What your own or your organization's settings rule out.** For example, Claude Code ignores folders that a repo adds while `permissions.blockReadsOutsideWorkingDirectories` is on, and a repo's `excludedCommands` while your organization doesn't allow commands outside the sandbox. SessionsAI asks Claude Code which managed settings apply when it matters, which can take a few seconds, and leaves such settings out if it gets no answer. The message that the worker started names them and the reason.
- **Other keys that Claude Code reads only from your own or your organization's settings**, such as `autoMode`. Its [settings reference](https://code.claude.com/docs/en/settings-reference) gives each key's scope.
- **A file with a value of the wrong type**, such as `"cleanupPeriodDays": "30"`. Claude Code ignores such a file whole in the repo itself. A worker still gets the file's `ask` and `deny` rules, its hooks and its sandbox's blocked paths, but nothing else from it, and all of the other file. The message that the worker started names the file and the key. If one of the rules or hooks is itself what Claude Code doesn't accept, a warning names it, since the worker runs without it. Fix the value in the file, and the next worker gets everything again.
- **Settings SessionsAI doesn't know**: top-level keys, and keys inside `permissions` or `sandbox`, that aren't in that reference, or were added to it after your version of SessionsAI. The same goes for a new word for a key that takes fixed ones, such as `tui`. No message says so. To see which, open the **SessionsAI Chat** output channel (**View > Output**, then pick it in the list) and look for "not known to SessionsAI". To give workers such a setting, put it in your own `~/.claude/settings.json`.

When something you would notice is left out, the message that says the worker started names it, once per VS Code window. The SessionsAI output channel lists every key left out, never its value. SessionsAI checks the finished settings once more before it passes them. If that check finds anything a repo couldn't set, the worker gets only the `ask` and `deny` rules, the hooks and the sandbox's blocked paths, and the message says so.

**Where it runs.** In a **Chat here** tab by default. Set `claudeSessions.agentVault.startWorkerIn` to `terminal` to start it in a terminal instead.

### Continuing a worker's session

You can close a worker's tab or terminal and go on later, also after a restart of VS Code. As long as the worktree is there, SessionsAI reads the repo's settings files again and passes them in as it did [when the worker started](#starting-a-worker-on-an-item), whenever it starts Claude Code there: for **Chat here**, **Resume Session**, **Continue in terminal**, a message sent to a terminal, a new session or handoff in the worktree, and [keeping a session warm](usage-and-cost.md#keep-the-prompt-cache-warm). They are the settings as they are now, so a rule you added since the worker started counts too. A worker that started in the folder itself has no worktree: its session continues there like any other, and Claude Code reads the folder's settings.

SessionsAI can't pass them when it doesn't start Claude Code itself: in the Claude Code extension's own chat, with **Copy Resume Command**, or when you type `claude --resume` yourself. A session there has only what Claude Code loads in the worktree. The same goes for a worktree you made yourself. If the settings can't be read or passed, the session starts without them, and a warning says why. If SessionsAI has no record that it made a worker's worktree, it passes nothing there, and the warning says so: start a new worker on the item, or commit the settings to the repo and bring that commit into the worktree.

A newer Claude Code can also refuse the settings SessionsAI passes, and then none of the repo's hooks and permission rules passed on apply. In **Chat here**, SessionsAI stops the reply when that happens, and the tab and a warning name the key that Claude Code doesn't accept. If you send the message again, it runs without those hooks and rules. When Claude Code restarts in the same tab, which a change of permission mode or effort can do, the first reply after that is stopped again. To have them apply, first take the key out of the repo's `.claude` settings files and choose **End chat**; your next message starts Claude Code with the rest. In a terminal, SessionsAI can't tell.

### Removing a worker's worktree

Once a worker's item is **Done** or **Disregard**, SessionsAI offers to remove the worktree it made for that worker. The folder of a worker that started in the folder itself is never offered or removed. Click **Remove** in the message to remove it, **Review…** to choose which ones to remove, or **Don't Ask Again** to stop the offers, which turns `claudeSessions.agentVault.offerWorkerWorktreeRemoval` off. Each worktree is offered once per VS Code window, and only while the Agent Vault view is open. You can also remove them at any time with **SessionsAI: Remove Finished Worker Worktrees…**, from the Command Palette or the Agent Vault view's **…** menu. It lists the worktrees that can go, ticked, except any made by an older version (see below). Removing one with a large `node_modules` can take a few minutes; a notification stays up until it is done.

Only the item in the vault the worker was started from counts. If you switch to another vault folder, a worktree made for the first vault's item is kept until you switch back, even if the other vault has a finished item with the same key. SessionsAI knows a vault by its folder, so it can't tell if you put a different vault in the same folder. If you have moved or deleted that vault folder, remove the worktree yourself with `git worktree remove`.

Older versions didn't note which vault a worktree was made for, so SessionsAI can't tell whether its item is finished. It never offers such a worktree in a message. **SessionsAI: Remove Finished Worker Worktrees…** lists it unticked, marked **status not known**, once it passes the checks below: check its item yourself, then tick it to remove it.

Nothing is removed until you click. SessionsAI checks each worktree again just before it removes it, and keeps any worktree that:

- has uncommitted changes, or untracked files that aren't gitignored;
- has a rebase, merge, cherry-pick, revert or bisect in progress;
- has files marked `skip-worktree` or `assume-unchanged`, since git doesn't report changes to those, or refs of its own under `refs/worktree/`;
- has another git worktree inside it;
- has an open pull request. SessionsAI asks the GitHub CLI (`gh`) about its branch's name, the branch it tracks, and every remote branch that contains the commit it has checked out, as far as your repo has fetched them. Once that commit is in the remote's default branch or in `main`, `master`, `dev` or `develop`, its work is merged, and only the branches exactly at it are asked about. If `gh` isn't installed, isn't signed in, or doesn't answer within 15 seconds, the worktree is kept;
- has commits that no remote and no other local branch has. A commit whose subject line is on a remote counts as merged, also with a pull request number such as `(#12)` added, as a squash merge does. On a detached HEAD, with no branch of its own, any commit that no branch, remote branch or tag has keeps it;
- is locked (`git worktree lock`);
- is open in a SessionsAI tab, a running terminal or the workspace, or holds a session that was active in the last hour. Only the tabs, terminals and folders of the VS Code window you are in count, so look in your other windows first.

In two cases it misses an open pull request, so the worktree can be removed (the pushed commits stay on the remote):

- its branch was pushed under another name, and the worktree has since moved off the pushed commits, for example by amending them;
- the worktree is on a detached HEAD whose commit is already merged, and the same remote branch then got more commits and a second pull request.

In three cases it keeps a worktree whose work is finished:

- **Several commits were squashed into one and their remote branch is gone.** Their subject lines are nowhere on the remote. Remove the worktree yourself with `git worktree remove`.
- **The remote's default branch has another name than `main`, `master`, `dev` or `develop`, and your repo doesn't know it is the default.** SessionsAI then can't tell that the work is merged, and an open pull request on any later branch keeps the worktree. Run `git remote set-head origin -a` in the repo once to fix it.
- **The worktree is exactly at the latest commit of a main branch that has an open pull request itself**, such as one from `dev` into `main`. It is kept until that pull request closes, or the branch moves on and your repo has fetched it.

When a worktree is kept, SessionsAI writes the reason to its **SessionsAI Chat** output. A worktree is removed with `git worktree remove`, never forced. Its branch is kept. If git can't delete the whole folder, for example because `node_modules` in it is a link to another folder, SessionsAI says so and leaves the rest for you to delete. The same goes for a removal that was interrupted, for example because the computer shut down: git may still list that worktree, and `git worktree prune` clears the entry once you have deleted the folder. SessionsAI only removes worktrees it made itself when it started a worker. Other worktrees, including any made before this feature, are never touched.

SessionsAI doesn't look for these two things, and they go with a removed worktree, so copy or commit them first if you need them:

- **Gitignored files**, such as `node_modules`, a `.env` file, or a separate clone inside an ignored folder. A repo you made with `git init` inside a tracked folder goes too.
- **Commits you left behind on a detached HEAD.** If you commit with no branch checked out and then check out something else, reset or amend, only the worktree's own reflog still has the old commit, and that is deleted with the worktree. Commits made on a branch stay in that branch's reflog.

If a worker never starts because its tab closed first, its new worktree is removed straight away, but only while it still holds nothing but the commit it was made on. If that takes more than a second, a notification shows until it is done.

## Sessions and items

With a vault folder set, SessionsAI connects each item with the sessions that worked on it, and each session with its items. It goes by git branch: an agent signs its vault writes with a name such as `ext-worker@my-branch`, and an item carries its branch in its assignee or in a link labelled `branch`. Nothing new is written to the vault, and no session id goes into it.

A session is connected to an item when:

- one of its agents signed a vault write with the item's branch, such as claiming it or adding a comment. This counts for each subagent run on its own, since an agent working in a run usually has its own branch;
- an agent claimed the item, even if its branch isn't on the item yet;
- the session itself ran on the item's branch, such as a session you started by hand in that branch's worktree.

A session that only wrote to an item without owning it, such as an orchestrator commenting on many items or a reviewer, is listed with those items as **touched**.

**In the Sessions view**, a session's row shows the item's key as a tag, coloured by its status. Click it to open the item's panel. If the session worked on more than one item, the tag shows **+N**. A session whose subagent runs worked on items, as an orchestrator's do, shows **N items** instead, which opens a list of them. On a row with a tag, right-click and choose **Open Vault Item…** to pick from every item the session worked on or touched.

**In a transcript**, the header shows the same item chip; click it to open the item. A subagent run's own tab shows the item that run worked on. **Session details** has a **Vault items** section listing the items, with the first item's latest HANDOFF under it; **Show more** shows a long HANDOFF in full. A link in the HANDOFF opens only if it is `http`, `https` or `mailto`, as in the item's panel. Items the session only touched are listed under **Touched**.

**In an item's panel**, the **Sessions** section lists the sessions and subagent runs that worked on the item, newest first. Each row says whether it **claimed** the item, **worked on** it, or ran **on its branch**. Click a row to open its transcript, or the run's own tab. Sessions that only touched the item are behind **Show N sessions that only touched it**.

**In the Sessions view's search**, type `vault:` and an item's key, such as `vault:SA-12`, to list only the sessions connected to that item. A session that only touched it shows a **touched SA-12** tag; one whose subagent runs worked on it shows **worked on SA-12**. It works with the other [search filters](sidebar-and-search.md#search), so `vault:SA-12 has:pr` finds the ones that opened a pull request. **SessionsAI: Search Sessions…** in the Command Palette takes `vault:` too, and lists the same sessions, with **worked on SA-12** or **touched SA-12** at the start of each row. It answers while the Sessions view or an item's panel has the vault open; otherwise `vault:` finds nothing there.

The tags and chips follow the vault as agents write to it. While the Sessions view is open and a folder is set, SessionsAI keeps the vault open for them, after the session list has loaded, so the list never waits for the vault. With no folder set, none of this is shown. Copilot CLI sessions, and their subagent runs, are connected the same way, by their vault writes and their branch.
