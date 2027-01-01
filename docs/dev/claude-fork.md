# Forking a Claude Code session from Chat here

Finding for SA-734: what `--fork-session` does with Chat here's own flags, for **Fork session** (SA-737) and **Fork from
here** (SA-739). Nothing here ships in the extension. The recommendation is section 9. What was known before is in
[`rewind-and-checkpoints.md`](rewind-and-checkpoints.md) section 3.

**Tested against:** Claude Code `2.1.357`, the native `claude.exe` on Windows 11, on 2026-12-29. Each answer says how it
is known:

- **Real:** run with the signed-in account on Haiku, with exactly the flags `chatArgs` (`src/claudeChat.ts`) builds, the
  user's settings loaded and checkpoints on, in a throwaway folder. 10 turns reached the model.
- **Stand-in:** the same program and flags, with `ANTHROPIC_BASE_URL` pointing at a small local server that answers with
  scripted replies and tool calls, a made-up key, `CLAUDE_CONFIG_DIR` in the scratch folder,
  `--setting-sources project --strict-mcp-config`, and hooks off except for `/goal` and the schedules. No model is
  reached. It shows exactly what each request carries, so it is good for what Claude Code does with the log. It says
  nothing about the prompt cache or about what a model makes of a fork.
- **Read:** from Claude Code's changelog, not run.
- **Inferred:** follows from the above, not run.

The driver is [`scripts/trial-claude-fork.mjs`](../../scripts/trial-claude-fork.mjs). Most cases were run once or twice.

## 1. In short

- It works with Chat here's flags, and **the original's log stays byte for byte the same**, also while it is mid-turn.
- **`--session-id` and `--name` are honoured**, so Chat here can choose the fork's id and title before it starts.
- The agent carries over, and mostly the model. **The permission mode and the effort do not.**
- To fork just before a message, `--resume-session-at` takes **that message's record's `parentUuid`**. That holds for a
  line sent mid-turn, and before a compaction.
- The first request is read from the prompt cache, as a plain resume's is.
- Rewind works in a fork, files included. But it restores the shared files, so **it can undo what the original did**.
- Not copied: subagent logs, running work and the plan file. `/loop` schedules and `/goal` stay with the original while
  it is open, but **both sessions can end up running them** later.
- `/clear` in a resumed fork leaves a record that looks like a fork's. Other logs tell the two apart (section 6).

## 2. Starting a fork

The command is Chat here's own with `--fork-session` added:

```
claude -p --resume <original-id> --input-format stream-json --output-format stream-json --include-partial-messages
       --verbose --replay-user-messages --include-hook-events --permission-prompt-tool stdio --permission-mode <mode>
       --model <model> --fork-session --session-id <new-uuid> --name "Fork: <title>"
```

**When the new id comes (real).** Before the first message nothing is written: 8 s in, there was no new log.

- When the session has a name, one `system` / `session_title_changed` event comes 0.6 to 1.6 s after the start, and it
  already carries the new `session_id`. A session with no name gave none (stand-in).
- `init`, with the new id, follows the first message: 0.9 s after it in a process already up, 0.8 to 1.5 s after the
  start in one that got its message at once. With the stand-in the log was there 94 ms after the message, `init` after
  135 ms.
- Every event of the process carries the new id, never the original's.
- **One exception to "nothing before the first message":** see background work in section 7.

**What is honoured and what is kept:**

| | In the fork | How known |
|---|---|---|
| `--session-id <new-uuid>` | used as the fork's id | real |
| `--session-id` of a session that exists | exit 1, `Error: Session ID … is already in use.`, no events | stand-in |
| `--session-id` of **the original** | **no fork: the turn is added to the original's log**, with no warning | stand-in |
| `--session-id nope` | exit 1, `Error: Invalid session ID. Must be a valid UUID.` | stand-in |
| `--name "Fork: …"` | the log's `custom-title` and `agent-name`, kept by a later `--resume`; quotes, `&` and `%` arrive as written | real; characters: stand-in |
| no `--name` | the original's name, so both have the same title | real |
| Model, no `--model` | the original's last model, but not always ([section 10](#10-how-chat-here-starts-one-sa-737)) | stand-in |
| `--model` | used | real |
| Agent | the original's. `--agent <other>` is ignored | real; ignored: stand-in |
| Permission mode, no `--permission-mode` | **not kept**: a fork of a `plan` session came up as `default`, what the settings gave | stand-in |
| `--permission-mode` | used | real |
| Effort, no `--effort` | **not kept**: `low` in the original, the model's default in the fork, as after a resume | stand-in |

**In the fork's log** the copied records keep their `uuid`, `parentUuid` and times, and get the new `sessionId`. Only the
branch that is live is copied: a turn cut by a rewind is not. The original's log had the same bytes after every fork.

**A fork's `total_cost_usd` starts at the original's total** (real: a fork whose only message was `/context`, with no
API request, reported the original's cost). A turn's own cost is `model_usage_since_last_result`, as in
[`claude-stream-json.md`](claude-stream-json.md) section 9.

**Failures (stand-in):**

| Case | Result |
|---|---|
| The original is not there | `error_during_execution`, `No conversation found with session ID: …`, exit 1, no `init`, no log |
| `--resume-session-at` a wrong point | `error_during_execution`, `No message found with message.uuid of: …`, exit 1, no `init`, no log |
| The API cannot be reached | `init` comes, then a `result` with `is_error`. **The fork exists**, with the message in its log. A plain `--resume` of it goes on |
| The same fork command run again after that | refused, the id is in use. With no `--session-id` it would make a second fork |
| Started in another folder | works. The fork's log is in that folder's project |

So `init` divides the two: before it nothing was made, and after it the fork is a session like any other. That holds for a
process that ends by itself. One that is killed can leave a log before `init`, or none after it, so Chat here goes by the
log ([section 10](#10-how-chat-here-starts-one-sa-737)).

## 3. Which point `--resume-session-at` needs

**The `parentUuid` of the record of the message to fork before.** The fork holds everything up to and including that
record, whatever its type: a reply, a tool result, a `system` record or an `attachment` all worked. The requests show
that the message itself and everything after it are left out (stand-in, each point; real for the two marked).

| Fork before | Its record | What the fork holds |
|---|---|---|
| A typed prompt (real) | the `user` record | the turns before it |
| A project slash command | the `<command-message>` `user` record | the turns before it |
| A prompt that follows `/context` | the `user` record; its parent is a `system` / `local_command` record | the turns before it, `/context` included |
| A line taken into a running turn (real) | the `queued_command` **attachment** record; its parent is the tool result before it | the running turn up to that tool result, without the line |
| The second of two such lines | its attachment record; its parent is the first line's | the same, with the first line |
| A prompt **before** a `/compact`, also with two compactions since | the `user` record | the full turns before it, **not the summary** |
| The first prompt after a `/compact` | the `user` record | the summary and the last reply it kept |
| A prompt kept by a rewind | the `user` record | the turns before it, without the cut ones |
| **The first prompt** | its `parentUuid` is null | there is no point to name |
| A prompt with images; one after it (SA-739) | the `user` record | the turns before it; the image is in the later fork, whole |
| A prompt that was rewound to, with or without a turn since (SA-739) | the `user` record, which the rewind cut; its parent was kept | the turns before it |
| **The last prompt before an automatic compaction**, or a line sent mid-turn before one (SA-739) | its record; its parent was kept by the compaction | **the summary** and what was kept up to there, **not the turns before it** |

What does not work or needs care:

- **A mid-turn line's `source_uuid`** (what Rewind sends, `seen` in the transcript's entries) is refused with `No message
  found`. The point is the attachment record's `parentUuid`, which the parser does not hand out today.
- **Without a point the whole session is forked.** So a message with no parent has to be refused, never sent without
  `--resume-session-at`. A first prompt can have a parent and still nothing before it: `/goal` as the first message has
  a `goal_status` attachment there. The test is whether an earlier prompt is on the chain, not whether there is a
  parent.
- **A point inside a rewound cut** is refused with `No message found`. The transcript does not show those messages.
- **A record that a later compaction kept** is a special case: naming it gives the summary and what was kept up to it, not
  the full history. The compact boundary lists them in `compactMetadata.preservedMessages`. A `/compact` keeps the last
  reply, which no prompt follows on from. An automatic one comes between a prompt and its reply, or between two steps of
  a turn, and keeps up to 9 records from before it, so the prompt's own parent can be among them (case `picked` of the
  driver, SA-739). It was so for 1 of 972 messages in the logs here. In a fork's own log such records come after the
  boundary, and there the point is as good as any other.
  Older boundaries have only `preservedSegment`, with the first and the last record kept (`headUuid`, `tailUuid`), and
  2.1.357 still goes by it: the fork gets the summary there too (scripted server, SA-739). The records between the two
  are found along `parentUuid`. If that way is not in the log, every point before the boundary is refused.
- **A `progress` record**, which older versions logged with a `uuid`, can be a prompt's parent. Naming it is refused with
  `No message found`. Naming what it follows on from works, with the full history (2.1.357, scripted server, SA-739). So
  step over them, as `ForkChain` in `src/sessionParser.ts` does for the button and for the check before a start.
- **A line queued mid-turn can be logged twice** in older versions (seen on 2.1.292): as an attachment, and later as a
  `user` record that starts its own turn, with the attachment on its chain. Fork before the attachment, or the fork has
  the line in it already. That attachment can also fall between a tool call and its result.
- **A local command** such as `/context` has a meta record before its `<command-name>` record. Fork before that one, so
  that the fork does not end on a caveat about a command it does not have (inferred).
- **A point between a tool call and its result** is taken, and the missing result is filled in as `[Tool result missing
  due to internal error]`. A message's own `parentUuid` does not fall there, but for such an older line.
- A fork from before a compaction carries all of that history again. Close to the context limit, its first message can
  start a compaction of its own (inferred).

## 4. Forking while the original is open

**It is safe for the log.** Forked during a Bash call (real and stand-in) and during a streaming reply (stand-in), the
original's log kept every byte it had. Its turn finished as usual, and its next turn knew nothing of the fork. The two
processes write two files, so nothing interleaves, unlike two processes on one session.

**What the fork holds of the unfinished turn:** the turn's prompt, and what was logged so far.

- A tool call still running gets a made-up result: `[Tool call interrupted: the session ended before this call's result
  was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]`,
  then an assistant record `No response requested.` Asked about it, Haiku said that the call had been interrupted. The
  original was in fact still running it.
- A reply that was still streaming is not there: only its prompt, then `No response requested.`
- A line written during the call and not taken in yet is not there.
- The fork does not go on with the turn by itself. It answers its own first message.

**To leave the running turn out,** give `--resume-session-at` the `parentUuid` of the prompt that started it (stand-in).
The fork then holds only finished turns, with no interrupted call.

**Both sessions work in the same folder.** Nothing keeps one from changing a file the other is editing.

## 5. The prompt cache

Real, Haiku, minutes after the original's last request, with the same flags. Each is the fork's first request:

| Fork | Read from the cache | Written |
|---|---|---|
| Whole | 34,347 | 66 |
| Before the second prompt | 33,800 | 1,062 |
| During a Bash call | 35,296 | 324 |
| Before a line sent mid-turn | 35,489 | 67 |
| A fork of the first fork | 34,413 | 1,019 |

A plain resume of the original read 34,351 and wrote 945. So a fork costs what a resume costs, for as long as the
original's cache is warm. Another model, or a cold cache, pays for the whole conversation, as on a resume (inferred).

## 6. A fork of a fork, and `/clear`

The new log's `derived-from` record, all real. A is an original, B a fork of A, C a fork of B:

| Session | `sessions` |
|---|---|
| B | `fork:A` |
| C | `fork:A`, `fork:B` |
| B after a later `--resume` | a second record, the same |
| B after a `/compact` in it | `fork:A`, `compact:B` |
| A fork of that | `fork:A`, `compact:B`, `fork:B` |
| `/clear` in C, in the process that made C and had taken a turn | `clear:C` |
| `/clear` in B, **resumed** | `clear:B`, `fork:A` |
| `/clear` in C, resumed | `clear:C`, `fork:A`, `fork:B` |
| `/clear` as a fork of A's very first message | `clear:<the fork>`, `fork:A` |
| `/clear` in A, resumed | `clear:A` |
| A fork of the session that `/clear` in A made (Z) | `clear:A`, `fork:Z` |

- **A fork of a fork lists the oldest first.** The inherited entries come first and the new `fork` entry after them. So
  taking the last `fork` entry, as `sessionParser.ts` does, names the right original: our parser gave B for C.
- **`/clear` is different: its own entry comes first and the inherited ones follow.** The new session is empty, but its
  record still has the fork's entry, so our parser called it "Forked from A" until SA-764. Chat here never sends
  `/clear` ([`claude-stream-json.md`](claude-stream-json.md) section 13). It would come from a terminal, which was not
  driven here.
- The record alone cannot always tell the two apart: compare the last row with `/clear` in B.
- `derived-from` records are written only with a signed-in account. No log made with the stand-in has one.

### Telling a cleared session from a fork of one (SA-764)

A record that opens with `clear:P` and names a fork after it is one of two things: P's own list behind that entry (the
session `/clear` started, no fork), or the list of a session started so with `fork:X` added (a fork of X). The parser
keeps what the record says (`clearedFrom`), and `forkedFromId` in `src/forks.ts` decides from the logs of the sessions it
names, X being the last `fork` entry:

| What is there | Then |
|---|---|
| Any session among the `fork` entries whose own record opens with the same `clear:P` | a fork of X. That session came after the `/clear`, so P's list cannot name it |
| X, and it does not open so | no fork. A fork of X would have X's list in front |
| Not X, but P, whose own last fork is X | no fork: P was |
| Not X, but P, and it names another or none | a fork of X, "original gone" |
| Neither | **not called a fork** |

- **Why neither means no fork.** Either answer can be wrong. "Forked, original gone" on an empty session claims
  something about it that is not so. Without it, a real fork lacks a label that had nothing to open.
  `forks.ts` does not guess elsewhere either.
- **Costs do not depend on it.** Each request that several logs hold is counted once whatever the answer
  (`repeatedRequests.ts`). The answer only sets which session it is listed under, and a cleared session shares none with P.
- **Not used: the log's own `queue-operation` records.** In these runs a fork's log started with some, later than its
  first copied record, and a cleared session's had none before the `/clear`. That rests on times and on records that have
  nothing to do with forks.
- **Can still be wrong** when a log lacks the record it should have, as some older forks do. With X gone and P such a
  fork, the cleared session is called a fork. With X there but such a log, a fork of X is not. Neither was seen.

### Telling a fork's own tool calls from the copied ones (SA-786)

By the call's id: `tool_use.id` in the fork's log and in its original's. A copied record keeps it with the rest of its
message, and each new call has an id of its own. So a call whose id the original's log has too was copied. In a fork of a
fork as well, since its original's log holds everything it copied.

Checked against the records' `uuid`s in the 7 forks on this computer that name an original still there (Claude Code
2.1.288 to 2.1.337, 207 tool calls): 130 were in the original by both, 77 by neither, and none by only one of the two.

`ownVaultWork` in `src/vaultWork.ts` uses it for agent vault items. Not used: times, since the original goes on after the
fork, and the place in the log, since no record marks where the copied part ends. With the original gone nothing tells,
and all of the calls count as the fork's.

## 7. What else a fork gets

Stand-in unless it says otherwise.

**Rewind.** The fork can rewind to its own prompts and to the copied ones, both the conversation (`rewind_conversation`)
and the files (`rewind_files`), also before its first turn and after a later resume. A dry run on a copied prompt in a
real fork listed the file too. `2.1.357` copies the `file-history-snapshot` records and hard-links the copies under
`~/.claude/file-history/<fork-id>/`, so deleting the original's does not break them (inferred). In the fork seen on
`2.1.337` the records were not copied.

**But a file goes back to what the fork's own history says, whoever changed it since.** With a file at `two` when the
fork was made, the original then wrote `three`. A rewind in the fork to a prompt that had found it at `one` put it back
to `one`, and the original's edit was lost. Even a rewind to the fork's own first prompt lists that file. A file that
only the original touched after the fork was left alone. The dry run lists what would change, so the confirm shows it,
but not that another session made the change. The changelog has such fixes for VS Code's own fork (2.1.326, 2.1.346).

**Subagent logs are not copied.** The fork has no `subagents` folder. Its log still has the calls and their results, but
the runs are only in the original's folder. When Claude in the fork writes to such an agent, it is told `could not be
resumed: No transcript found for agent ID`. The changelog says that VS Code's own fork copies them (2.1.347).
The fork's transcript reads them from the original's folder (SA-785, `readShownRuns` in `src/sessionStore.ts`). They are
only shown: what the fork costs still comes from its own folder.

**Large tool outputs are not copied either.** The fork's log names the file under the original's `tool-results` folder.

**Background agents and shells** stay with the original, run on and report there. The fork is told that they "didn't
finish before the previous session ended", which is wrong while the original is open. These notices come **at the start,
before any message**: `task_notification` events with `reason: "unfinished_at_resume"`, then an `init` and a `result`
with `num_turns: 0`. With them the fork's log is written. No API request is made. A plain resume does the same, so the
chat already meets that extra `result`. In the fork's log an agent's notice has the status `failed`, where a plain
resume's has `stopped`, with the original open or not (2.1.358, SA-896,
[`scripts/check-unfinished-agents-notice.mjs`](../../scripts/check-unfinished-agents-notice.mjs)).

**The plan file is not copied, and the fork gets a new plan file name.** Two things follow:

- ExitPlanMode in the fork asks with no plan (`input: {}`), so a plan card would be empty until Claude writes the plan
  again. The original's still asks with its plan.
- The copied history still names the original's plan file, so Claude in the fork may write to that one (inferred). A
  fork that starts in plan mode, as the original was, got no new message naming its own file.

**`/loop` and `/goal`.** Claude Code looks at whether the original is open:

| | `/loop` with an interval (a cron job) | `/goal` |
|---|---|---|
| Fork made while the original is open | none in the fork; only the original's ran | none; a `fork_briefing` record tells Claude that it stayed with the original |
| That fork, resumed while the original is still open | none | none |
| That fork, resumed after the original closed | **the job is there** | none |
| Fork made after the original closed | **the job is there and ran** | **active, and checked after the first turn** |
| The original, resumed | still there | still active |

So after the original closes, both sessions can have the job, and both run it when both are open. A single wakeup
(`ScheduleWakeup`, a `/loop` with no interval) never ran in a fork, with the original open or closed.

## 8. Not settled

- A terminal: `/fork`, `/branch`, `--fork-session` without `-p`, and `/clear` in a terminal's fork. None was driven.
- Whether Claude Code sees that an original is open in a terminal, for the `/loop` and `/goal` rows above. Here it was
  open in another stream-json process.
- An automatic compaction, and one that keeps more than the last reply. All compactions here were `/compact`.
- A fork while the original waits for a permission. It should be as during a tool call (inferred).
- An original made by a much older Claude Code.
- The changelog says that 2.1.348 stops `claude -p` from going on with a session on another account and names
  `--fork-session` as the way on. Read only.

## 9. Recommendation

### Fork session (SA-737)

First message only, with the picks of the tab as for any chat:

```
claude -p --resume <original-id> <Chat here's flags> [--permission-mode <mode>] [--model <model>] [--effort <level>]
       --fork-session --session-id <new-uuid> --name "Fork: <title>"
```

Every later process: `claude -p --resume <new-uuid> <Chat here's flags>`, with none of the last three.

1. **Make the id in the extension** (a new random UUID, never the original's) and keep it with the tab from the start.
   If a log with that id exists, resume it; if not, fork. That rule covers a reload, a restart, the retry without
   `--include-hook-events`, and a process that died early. It can never fork twice, and Claude Code refuses the id if it
   is wrong.
2. **Start the process with the first message, not before.** An original with unfinished background work makes the fork
   write its log at once.
3. **Pass `--name` always**, or two sessions have the same title.
4. **Show the original's permission mode and effort in the new tab's pickers and pass them.** Claude Code does not carry
   them over. The model and the agent it does; `--agent` is not needed.
5. **No `init` means no fork:** put the message back in the box and show the `errors` text or stderr. After `init` it is
   a normal chat, whatever the `result` says.
6. **Do not ask the "two processes on one session" question.** Say once that both sessions work on the same files.
7. **When the original is mid-turn,** leave the running turn out with `--resume-session-at <parentUuid of the prompt that
   started it>`, and say so. Otherwise Claude is told that a call was interrupted that is still running. If that turn is
   the first, there is nothing to fork yet: refuse. Forking everything so far also works, if the user prefers it.
8. **Warn, do not refuse,** when the original has a `/loop` job or a goal: the fork may run it too. If it has background
   work, say that this stays with the original.
9. **Look in the original's folder for a copied subagent's run** (`forkedFrom`, and on up for a fork of a fork) when the
   fork has no log of it.

### Fork from here (SA-739)

The same command with the point added, on the first process only:

```
       --fork-session --session-id <new-uuid> --name "Fork: <title>" --resume-session-at <parentUuid of the message's record>
```

1. The parser has to give each of the user's messages this point. For a line taken in mid-turn it is the `queued_command`
   attachment record's `parentUuid`, not `source_uuid`. For a local command it is its caveat record's.
2. **Refuse** (do not offer the button) on a message with no earlier prompt or reply before it (a `/model` alone is
   none), on one whose parent is not in the log, and on one whose parent a later compaction kept. Never fall back to a fork
   without the point.
3. Offer it on a line sent mid-turn: the fork then holds the turn up to the tool result before the line. Offer it before
   a compaction too, and say that the fork holds the full earlier conversation, not the summary.
4. It can be offered while the original runs, for every message. Those of the running turn are no different: what comes
   before a message is logged by then and does not change.
5. Say that the files stay as they are now.

### Rewind in a fork

Keep it: it works for the conversation and the files, on copied prompts as well. Conversation Only needs no change. For
Conversation and Code and Code Only, add one line to the confirm in a fork: the files are shared with the original, and
its later changes to the listed files are undone too. Do not hide the button.

## 10. How Chat here starts one (SA-737)

`src/forkStart.ts` decides how each process starts, and `ClaudeChat` (`src/claudeChat.ts`) asks it until the fork is known
to be there. Found while building it, all with the stand-in (cases `kill`, `model` and `endings` of the driver, and `tasks`):

**The log is written in steps.** A first piece with no message in it (about 300 to 1,300 bytes: the title, the mode) comes
up to 0.4 s before the copied conversation, and `init` falls between the two or just before the first. So neither a log
nor an `init` says that there is a fork. A log with a message in it does.

| The process was killed with | The message | The next process |
|---|---|---|
| no log | back in the box | forks with the same id |
| a log just begun | back in the box | forks with a **new** id: the first can be neither resumed nor used again |
| the conversation logged, without the message | back in the box | resumes |
| the message logged | not in the box | resumes |

A log that can't be read just then (another program has it open for itself) says nothing: the fork keeps its id and nothing
starts until it can be read. Nor does anything start while a killed process whose exit was never reported is still alive,
unless the fork is known to be there: then the next process starts beside it, as in any chat.

Killed at 64 moments from 1.45 to 2.2 s after the start, half of them with unfinished background work in the original:
one fork each time, with the message in it once, and the originals' logs unchanged.

**The extra turn's `result` says whose it is.** Unfinished background work gives a turn before the message's (section 7).
Its `result` has `"origin":{"kind":"task-notification"}`, `num_turns: 0` and an empty `result`. A turn that the chat's
message started has no `origin`. So `LiveChat.result` needs no log to tell them apart, in a fork or in a plain resume.

**A turn can end on a tool's result.** A hook that says not to go on ends it with a `hook_stopped_continuation`
attachment, and `--max-turns` with a `max_turns_reached` one (case `endings`). With neither, a tool's result last means
that the turn still runs, or was cut short. Several tools at once, hooks in the background and lines sent mid-turn all
ended in a reply that nothing older came after.

**A refusal is a `result` with no `init` before it,** with `is_error`, `errors` and a `startup_failure_reason`
(`resume_target_not_found` when the original is gone). A plain `--resume` of a session that is gone gives the same, and the
chat then gives the message back too ([claude-stream-json.md](claude-stream-json.md), "Errors" in section 2).

**With no `--model` the last model is not always kept,** in a fork or in a resume. An original that ran on Sonnet went on
on Haiku once the settings named `haiku`, but stayed on Sonnet when they named `opus` or nothing. One that ran on Opus
stayed on it under each. Why is not known.

**So a fork is given the `--model` a resume of the original would get, and none where that gets none** (`seedModel` in
`src/transcriptPanel.ts`). The log's model id lacks the `[1m]` that asks for the 1M context window, so naming it can take
that window away. Case `window`, with an API key, by the `contextWindow` in the turn's `result`:

| The original ran on | Fork, no `--model` | Resume, no `--model` | Fork with the log's id |
|---|---|---|---|
| `claude-sonnet-4-5[1m]`, 1M | the settings' or default model, its window | the same | **200K** |
| `claude-sonnet-4-5`, 200K | the settings' or default model, its window | the same | 200K |
| `opus` (Opus 5.6), 1M | still Opus 5.6, 1M | the same | 1M |

Each under four settings (no model, `haiku`, `claude-sonnet-4-5[1m]`, `claude-sonnet-4-5`): fork and resume never differed.
