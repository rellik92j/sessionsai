# Rewind and checkpoints in Chat here

Finding for SA-125: whether Chat here can offer what `/rewind` does in a terminal (take the conversation back to an
earlier prompt, restore the files Claude edited since, or both), and what it costs. Nothing here ships in the
extension. The follow-up build work is SA-322, SA-323 and SA-324.

**Tested against:** Claude Code `2.1.337`, the native `claude.exe` on Windows 11, on 2026-12-06. Every run used a new
throwaway folder and session, the `haiku` model, `--setting-sources project`, `--strict-mcp-config`,
`--settings '{"disableAllHooks":true}'` and `--permission-mode acceptEdits`, over the same stream-json command as
[`claude-stream-json.md`](claude-stream-json.md) plus `--replay-user-messages`. The driver was a throwaway script that
writes the turns and control requests below and logs every event. The shapes are real; text, ids and paths are
placeholders.

## 1. Files: `rewind_files`

The control request, written to stdin like the others in `claude-stream-json.md`:

```json
{"type":"control_request","request_id":"r1","request":{"subtype":"rewind_files","user_message_id":"<user-uuid>","dry_run":true}}
```

`user_message_id` is a user prompt's `uuid`: the `--replay-user-messages` echo's `uuid`, which is also the log
record's. The files go back to how they were **just before that prompt**, so the prompt's own edits are undone too.

**Without checkpointing it is refused.** In a process started the usual way, after a Write and an Edit:

```json
{"subtype":"success","request_id":"r1","response":{"canRewind":false,"error":"File rewinding is not enabled."}}
{"subtype":"error","request_id":"r2","error":"File rewinding is not enabled."}
```

(the first with `dry_run: true`, the second without). The file stayed as edited.

**What turns it on: an environment variable, nothing else.** A print-mode process (`-p`, which stream-json is) keeps
file checkpoints only when started with `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1`. That is what the Agent SDK's
`enableFileCheckpointing` option sets (the SDK writes `true`). Claude Code reads the variable as it reads its other
boolean variables: `1`, `true`, `yes` and `on`, trimmed and in any case, are on, and anything else is off (from the
`2.1.337` binary). So a user who already exports `true` gets checkpoints in Chat here too, since the value they set is
kept. There is no CLI flag. The `fileCheckpointingEnabled` setting, which an
interactive terminal session reads (default on), does not count in print mode: passed through `--settings`, the same
request still said "File rewinding is not enabled." `CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING`, or a managed policy with
`fileCheckpointingEnabled: false`, turns it off even with the variable set (from the `2.1.337` binary, not probed).

**With checkpointing it works.** Same process, variable set: turn 1 wrote `notes.txt` (`one`), turn 2 changed it to
`two` and created `extra.txt`, turn 3 changed nothing. Rewinding to turn 2's prompt:

```json
{"subtype":"success","request_id":"r1","response":{"canRewind":true,"filesChanged":["<folder>\\notes.txt","<folder>\\extra.txt"],"insertions":1,"deletions":2}}
{"subtype":"success","request_id":"r2","response":{"canRewind":true,"skippedLinks":0}}
```

The dry run lists the files and line counts without touching them; the real one put `notes.txt` back to `one` and
deleted `extra.txt`, which turn 2 had created. The conversation is not touched: Claude still remembers turns 2 and 3.
Rewinding the same session to turn 1's prompt later deleted `notes.txt`.

**Bash changes are not tracked.** With the variable set, two turns that wrote a file through Bash
(`echo … > b.txt`) gave `canRewind: true, filesChanged: []`, and the file kept turn 2's content. A rewind restores what
the file tools changed and nothing a command did.

**What it leaves on disk and in the log.** Before a turn's first Edit or Write of a file, Claude Code copies the file
whole to `~/.claude/file-history/<session-id>/<hash>@v<n>`, one copy per version. The log gets one
`file-history-snapshot` record per prompt and one `file-history-delta` per file the turn touched:

```json
{"type":"file-history-snapshot","messageId":"<user-uuid>","snapshot":{"messageId":"<user-uuid>","trackedFileBackups":{"notes.txt":{"backupFileName":"<hash>@v2","version":2,"backupTime":"…","realParentDir":"<folder>"}},"timestamp":"…"},"isSnapshotUpdate":false}
{"type":"file-history-delta","messageId":"<assistant-uuid>","snapshotMessageId":"<user-uuid>","trackingPath":"extra.txt","backup":{"backupFileName":null,"version":1,"backupTime":"…","realParentDir":"<folder>"},"timestamp":"…"}
```

(`backupFileName: null` is a file that did not exist yet.) The rewind itself writes nothing to the log. Neither
record has a `uuid` or `message`, and the parser already skips both without effect.

## 2. The same edits rewound later, from a terminal

A rewind later needs the snapshots in the log and the copies on disk, so it depends on what the process that made the
edits did. `claude --resume <id> --rewind-files <user-uuid>` restores files from a session and exits, with no turn:

| Session made by | `--rewind-files` |
|---|---|
| stream-json, checkpointing off | `Error: Failed to rewind: No file checkpoint found for this message.` (exit 1) |
| stream-json, checkpointing on | `Files rewound to state at message <user-uuid>`, from a new process after the first had exited |

`--rewind-files` is itself a print-mode path, so it also needs `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1`;
without it, both sessions got "File rewinding is not enabled."

`/rewind` in an interactive terminal was not driven (it is a TUI menu). It reads the same snapshot records, so edits
made by Chat here with checkpointing off will not be restorable there (it can still rewind the conversation), and
edits made with it on should be. That second half is what SA-322 asks to check by hand before saying so in the guide.

## 3. The conversation

### `rewind_conversation`: in the running process

```json
{"type":"control_request","request_id":"r1","request":{"subtype":"rewind_conversation","target_message_uuid":"<user-uuid>"}}
```

It works in a local stream-json process, with or without file checkpointing, between turns. Turn 1 "Remember apple",
turn 2 "Remember banana", rewind to turn 2's prompt, then turn 3 "Which words did I ask you to remember?": the answer
was apple only. The reply:

```json
{"subtype":"success","request_id":"r1","response":{"rewound":true,"targetMessageUuid":"<user-uuid>","prefillText":"Remember the word banana. Reply ok.","precedingAssistantUuid":"<assistant-uuid>","removedUserMessageUuids":["<user-uuid>"],"firstRemovedUuids":["<user-uuid>","<assistant-uuid>"],"lastKeptUuids":["<user-uuid>","<assistant-uuid>"]}}
```

The target prompt and everything after it go; `prefillText` is the cut prompt's text, for the box, as the terminal puts
it back to edit. The field is `target_message_uuid`; `user_message_id` is refused with
`rewind_conversation: target_message_uuid must be a string`.

**It has no dry run.** A `dry_run: true` field is ignored: the first request with it rewound, and the second one, meant
to be the real one, came back `{"rewound":false,"error":"target not found","reason":"target_not_found"}`. A confirm step
has to be built without asking the CLI first.

**In the log it is a branch, not a deletion.** The cut records stay in the file. The rewind adds a `last-prompt`
record that names the cut, and the next prompt is parented on the kept entry:

```json
{"type":"last-prompt","lastPrompt":"Remember the word banana. Reply ok.","leafUuid":"<kept-uuid>","explicit":true,"rewound":true,"cutUuid":"<user-uuid>","sessionId":"<session-id>"}
{"parentUuid":"<kept-uuid>","type":"user","message":{"role":"user","content":"Without tools: which words did I ask you to remember?"},"uuid":"<uuid>",…}
```

**The transcript view follows the live branch.** Before SA-323, `parseTranscript` read records in file order, so on
that log it showed apple, banana, and the new question, as if Claude still knew about banana. It now leaves the cut
turns out and draws one line where they were ("Rewound: 1 later prompt left out of the conversation"; "the rest of a
reply" when the cut held no prompt). The session's usage and cost still count the cut requests, since they were paid
for; the prompts still shown keep their own cost, and a cut that starts inside a shown prompt's turn counts toward it.
The fixtures are `test/fixtures/claude-code/rewound-in-place.jsonl` and `rewound-resume-session-at.jsonl`, the tests
`test/rewind.test.js`. A cut is found two ways (`RewindIndex` in `src/sessionParser.ts`):

- a `last-prompt` record with `rewound: true`: the subtree of its `cutUuid` is cut, as written;
- with no marker, the shape alone: a typed prompt parented on a record that already had a child earlier in the log,
  where that earlier branch gets no record after the prompt. Its subtree is cut. A branch that does go on after it is
  a second writer on the same session (`forked-session.jsonl`), not a rewind, and is kept.

**The second rule also hides dead branches in ordinary, unmarked logs.** A count over 203 local Claude Code logs
found 8 prompts with an earlier sibling, all with the earlier branch dead: 3 from these rewind runs, 2 where the
earlier child was an invisible `system` record (nothing changes on screen, and no line is drawn), and 3 with no marker
from everyday use: two terminal (`cli` 2.1.286) logs where a prompt was sent and taken back before any reply, then a
new prompt sent on the same parent, and one `claude-vscode` 2.1.220 log where a prompt and its reply were cut. Those
now show the "Rewound" line instead of the taken-back prompt. If a prompt is missing from a transcript, look in the
log for a later prompt whose `parentUuid` names a record that already had a child: the missing prompt is on the
branch that stopped there. Handoff facts and the sidebar's prompt details (`parseSession`) still read every prompt
(SA-327).

### Conversation and files together

With checkpointing on, `rewind_conversation` then `rewind_files` on the same prompt both succeeded, so cutting the
conversation first does not lose the file snapshots (the other order was not tried together): the file went back to `one`, and in the next turn Claude said the file held `one`.

### `--resume-session-at`: on the next start

`--resume <id> --resume-session-at <uuid>` (print mode only) loads the conversation up to and including that log entry.
It must be a chain entry's `uuid`; the kept turn's last assistant record worked. A wrong id fails at once: `No message found with message.uuid of: <uuid>` and an `error_during_execution`
result. Resumed at turn 1's reply, Claude knew only turn 1.

- **Without `--fork-session`** it appends to the same file. Every earlier line stays byte for byte; the new prompt is
  parented on the given entry, a branch as above but with no `rewound` `last-prompt` record. A later plain `--resume`
  follows the new branch: Claude did not see the cut turns.
- **With `--fork-session`** it writes a new session file with a new id. The kept records are copied in with their
  `uuid`s but the new `sessionId`, and the file's `derived-from` record names the original with `"via":"fork"`. The
  `file-history-*` records were not copied here; `2.1.357` copies them, and a file rewind in the fork works. The
  original file is untouched. Copied assistant records keep their message ids and times too, so `repeatedRequests.ts`
  counts each request once when sessions are added together (SA-714). In 8 forks on this machine (2.1.296 to 2.1.337):
  the oldest had no `derived-from` record; one fork's copied records, `derived-from` ones included, still had the
  original's `sessionId`; and the fork's file was always the one made later. An `api-request` record is not always
  copied, so the send time worked out for a copied request can be later in the fork.
- **The order in a fork's `derived-from` record** (confirmed on `2.1.357`, SA-734): the entries of the original's own
  record, then the new `"via":"fork"` one, then others the new process adds. A fork C of B, itself a fork of A, lists A
  and then B, so `sessionParser.ts` takes the last `fork` entry. A session made by `/clear` in a resumed fork is the
  other way round, its own `clear` entry first and then the fork's. It is no fork, and other logs tell it from one
  (SA-764, [`claude-fork.md`](claude-fork.md) section 6).
- **A log can hold more than one `derived-from` record of its own.** In all 20 such logs here a later one repeats the
  earlier list, sometimes with more after it (`compact`), and one fork's second record names the same original as its
  first. So the last record that names a fork counts; one that names none takes nothing away.

**It only takes an entry on the live chain, so no branch can start inside a rewound cut** (SA-328, `2.1.340`,
2026-12-09, set up as above). `RewindIndex` cuts a marker's whole `cutUuid` subtree without asking when each record was written, so
a later prompt parented inside the cut would be hidden with it. The probe looked for a way to write one:

- One process sent apple, banana and cherry, rewound to the banana prompt, and exited, once with a further turn on the
  kept entry and once without. In both logs, `--resume-session-at` with the cut banana reply's uuid failed with
  `No message found with message.uuid of: <uuid>` and nothing was appended. The cut cherry reply and the cut banana
  prompt failed the same way.
- With no rewind at all, the same refusal: two plain turns (apple, banana), a `--resume-session-at` on the apple reply
  (a new branch), then one on the banana reply, which was now off the latest chain. The loader looks up the id only in
  the chain it rebuilds from the newest leaf, whether or not a `rewound` marker cut the rest.
- `rewind_conversation` in a fresh `--resume` process to the cut cherry prompt, with the latest prompt as
  `last_seen_user_message_uuid`: `{"rewound":false,"error":"target not found","reason":"target_not_found"}`.

So the marked rule's "the subtree is cut, as written" stays: the code was not changed. Also seen: in the process that
had just sent cherry, `rewind_conversation` to banana *without* `last_seen_user_message_uuid` was refused with
`stale_target`; with cherry as `last_seen` it rewound. Chat here always sends it (section 7). The interactive
terminal's `/resume` picker was not driven.

`--resume-drops-turn <user-uuid>` exists alongside it, to refuse the resume if the cut holds anything not from that
turn (queued messages, task notifications). Not tried.

How a fork behaves with Chat here's flags, which point to fork at, and what Rewind does in one:
[`claude-fork.md`](claude-fork.md) (SA-734).

### `fork_conversation`

The control request `{"subtype":"fork_conversation"}` answered `{"forked":false,"error":"unsupported"}` locally. It is
for Remote Control sessions, so a fork from Chat here means `--fork-session` at the next start.

## 4. Options and their cost

| | Files only | Conversation only | Both (what the terminal's `/rewind` offers) |
|---|---|---|---|
| How | `rewind_files` | `rewind_conversation` (or `--resume-session-at` on a restart) | both requests, conversation first |
| Needs checkpointing | yes, from when the edits were made | no | for the files half |
| Disk | a copy of each edited file per turn that edits it, under `~/.claude/file-history/` | nothing new | as files only |
| Speed | a file copy before an edit; nothing noticeable on these small files | none | as files only |
| Parser | none | must follow the branch (SA-323), or the cut turns stay on screen | as conversation only |
| `claudeChat.ts` | one control request and reply; refuse while busy | the same, plus the box gets `prefillText`, and the chat's own queue and pending bubbles must be cleared or kept | both |
| Limits | Bash changes are not undone | none found | both |

A fork (`--fork-session`) is a different feature, "branch from here into a new session", not a rewind. It needs a
restart, makes a second session in the sidebar, and was left out of the recommendation.

**Should Chat here start with checkpointing on? Yes.** It costs one environment variable at spawn (`spawnChat` in
`src/transcriptPanel.ts`; only the chat process, not the one-shot probes or keep-warm, which edit nothing), and disk in
proportion to the files Claude edits. Claude Code does the same for every terminal session by default, so a user
already pays it there. Edits made without it can never be rewound later, by Chat here or by `/rewind` in a terminal,
so every day it stays off is edits lost to rewind for good. It is worth doing before any rewind UI exists.

## 5. Recommendation

1. **Now:** start the chat process with `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` (SA-322). Small, no UI, and it
   makes "Continue in terminal" then `/rewind` able to restore Chat here's edits. **Done:** the chat process gets it
   (`FILE_CHECKPOINT_ENV` in `claudeChat.ts`); one-shot runs and probes do not, and a value the user already set for
   the variable is kept ([claude-stream-json.md](claude-stream-json.md) section 9). `/rewind` in a terminal on such a
   session is still to be checked by hand (section 6).
2. **Then:** have the transcript follow a rewound log's live branch (SA-323), which is needed for any rewind, including
   one done in a terminal on a session the sidebar shows.
3. **Then the feature:** a Rewind action on each of the user's prompts in Chat here, offering conversation and code,
   conversation only, or code only, like the terminal, with the dry run's file list in the confirm and the cut prompt
   put back in the box (SA-324, plan first). It runs in the live process with the two control requests; no restart and
   no fork. **Done** for conversation and code, and conversation only (SA-324; section 7 has what the build found).
   Code only, a typed `/rewind`, and the cut prompt's images back in the box followed in SA-330.

## 6. Not tested

- `/rewind` in an interactive terminal on a session Chat here made (section 2).
- Either request while a turn is running or messages are queued; the build should refuse both rather than find out.
- `--resume-drops-turn`. (A file rewind in a fork has been tried since: [`claude-fork.md`](claude-fork.md) section 7.)
- The terminal's `/resume` picker on a rewound session: whether it can start a branch inside the cut (section 3).
- How long `~/.claude/file-history/` copies are kept, and whether Claude Code's session cleanup removes them.
- Large files, binary files, and files outside the project folder.
- Copilot CLI and VS Code Chat sessions: this note is about Claude Code only.

## 7. What the build found (SA-324)

Probed on `2.1.337` the same way as above (haiku, a throwaway folder, checkpointing on), before Rewind was built:

1. **A prompt from an earlier process needs `last_seen_user_message_uuid`.** `rewind_conversation` in a process just
   started with `--resume`, before any turn, to a prompt an earlier process sent:
   `{"rewound":false,"prefillText":null,"precedingAssistantUuid":null,"error":"stale target","reason":"stale_target"}`.
   A turn in the new process first made no difference. Only prompts the same process sent could be rewound. The binary
   reads an optional `last_seen_user_message_uuid` on the request (with `unseen_later_turn` as the refusal when a later
   prompt exists that the client has not seen). Naming the latest prompt shown there, the same request rewound in the
   fresh process with no turn, and the next turn saw only the kept prompts. Chat here sends the last prompt its page
   shows. The binary also reads `allow_target_behind_compaction`, `allow_summarized_target` and
   `interrupt_if_running`; none is used.
2. **`rewind_files` works across processes.** A dry run in a new process, for a prompt from an earlier one, listed both
   files (`canRewind: true`), and the real one restored them.
3. **A rewind holds without a turn after it.** Rewind, let the process exit with no further turn, then a plain
   `--resume`: Claude saw only the kept prompts.
4. **A prompt before a `/compact` boundary.** Compacted and rewound in the same process: `rewound: true`. A compact
   made by an earlier process was not tried. The transcript after it still showed the compact and the prompt after it
   (the parser's cut stops at the compact boundary, which starts a new chain); that is a parser follow-up, not
   Rewind's.
5. `/rewind` sent as a `-p` turn: tried for SA-330 on `2.1.340`. It is not run, and nothing is rewound; the turn
   ends with no API call, and the log gets `local_command` records with "/rewind isn't available in this
   environment." ([`claude-stream-json.md`](claude-stream-json.md) section 21). Chat here keeps it in the box and
   points at the Rewind button.

### What counts as the latest prompt seen (SA-332)

Probed on `2.1.340` (haiku, a new throwaway folder per run, `--setting-sources project`, `--strict-mcp-config`, hooks
off, checkpointing on, Chat here's stream-json flags). One process sent "Remember apple", "Remember banana", then the
case below, and exited. A fresh `--resume` process, with no turn, then sent `rewind_conversation` to the banana prompt.

| Latest thing in the log | `last_seen` = the banana prompt | `last_seen` that works |
|---|---|---|
| `/say`, a project prompt command: a non-meta user record of `<command-name>` tags, then a meta record with the command's text | refused, `unseen_later_turn` | the `<command-name>` record's uuid; the next turn knew only apple |
| `/context`, a local command: a meta caveat record, the `<command-name>` record, a `system` `local_command` record | refused, `unseen_later_turn` | the `<command-name>` record's uuid |
| A prompt typed during a Bash call and taken into that turn: a `queued_command` attachment, no user record | refused; naming the typed prompt that started the turn (the latest Rewind button) is refused too | the attachment's `source_uuid` (also the replay's uuid and the `remove` queue operation's `commandUuid`) |
| A line written during a text-only reply, which ran as a turn of its own | refused | its own user record's uuid: it is logged as a plain prompt, with no `queued_command` |

- **The same process refuses too.** With the same three records sent in one process, `rewind_conversation` to banana
  naming banana as `last_seen` was refused with `unseen_later_turn`; naming the `/say` record rewound. Without any
  `last_seen`, a prompt the same process sent still rewinds (section 7, item 1).
- **"Queued, then its own turn" did not occur.** A `queued_command` repeated later by a user record that starts a turn
  (the shape the parser has handled since 2.1.292) was not seen on 2.1.340: 0 of 35 typed queued prompts across 215
  local logs. A prompt taken in mid-turn is the common case: 12 of the 215 logs end with one, and 12 end with a slash
  command (`/compact` among them). All 36 typed `queued_command`s seen (2.1.219 to 2.1.340; cli, sdk-cli and desktop)
  carry `source_uuid`.
- **A queued prompt can be a rewind target.** In a fresh process, `rewind_conversation` with both `target_message_uuid`
  and `last_seen` set to an absorbed prompt's `source_uuid` rewound (`prefillText` was the queued line), and the next
  turn knew only the prompts before it. Chat here offers it since SA-408 (below).

So the transcript gives every user entry the id Claude Code knows it by (`seen`: a prompt's uuid, a command's
`<command-name>` record's uuid, a queued prompt's `source_uuid`), and the page sends the last one it shows. A prompt
queued and then repeated by a user record gets that record's uuid as well, and with it a Rewind button. Not probed: a
task notification that starts its own turn, a terminal `!` command, and a peer message between turns. None of them
gets a `seen` id.

### Rewinding to a prompt taken into a running turn (SA-408)

Probed on `2.1.340` (haiku, a new throwaway folder, the same flags as SA-332), in one process: "Remember apple"; then
"Write notes.txt = one, then `sleep 12`, then reply ok", and during the Bash call "Edit notes.txt to two, remember
cherry", which was taken into the turn (Claude edited the file to `two`). SA-332's surviving fresh-process log has the
same shapes.

- **The cut in the log.** `rewind_conversation` with `target_message_uuid` and `last_seen_user_message_uuid` both the
  queued line's `source_uuid` answered `rewound: true`, `prefillText` the queued line, and `removedUserMessageUuids`
  listing the attachment's uuid and the `source_uuid`. The `last-prompt` marker it wrote has `cutUuid` = **the
  `queued_command` attachment record's own uuid**, not the `source_uuid`; `leafUuid` is the tool result before the
  attachment, and `lastPrompt` is the text of the typed prompt that started the turn. The next prompt is parented on
  that tool result. The next turn knew apple and "create notes.txt = one", and nothing of cherry or two. So the
  parser's marked rule finds the cut by record uuid as for any rewind, and the shape rule finds it as well (the new
  prompt's parent had the attachment as an earlier child).
- **No code rewind to that point.** A `rewind_files` dry run with the `source_uuid` answered `canRewind: false, "No
  file checkpoint found for this message."`, and so did one with the attachment's uuid. A queued line gets no
  `file-history-snapshot`, and the Edit it caused wrote no `file-history-delta` (the file was already tracked under
  the turn's snapshot). Only the typed prompt that started the turn has a checkpoint, and restoring to it also undoes
  the turn's earlier Write. The conversation rewind left notes.txt at `two`.

So the transcript gives a prompt taken in mid-turn (main log only) a Rewind button on its `source_uuid`, marked
mid-turn. SA-408 offered only Conversation Only there; SA-418 added Code Only (below). The Rewound line counts the
line as a later prompt; the cost of the rest of that turn stays with the typed prompt that started it. Not probed: a
line taken in between two tool calls of a subagent (it has no button), and a `/compact` between the line and the
rewind.

### Code Only on a prompt taken into a running turn (SA-418)

Probed on `2.1.354` (haiku, a new throwaway folder per case, Chat here's flags, `--setting-sources project`,
`--strict-mcp-config`, hooks off, checkpoints on). The probe script is in a comment on SA-418.

- **The queued line still has no checkpoint**, by its `source_uuid` or the attachment's uuid, in the same process or a
  fresh `--resume`. The prompt that started the turn has one: a dry run on it lists the file written before the line and
  the one written because of it. Both `file-history-delta` records name that prompt's snapshot.
- **It covers everything since, not only that turn.** After one more typed turn that wrote later.txt, the same dry run
  listed later.txt as well.
- **A project slash command starts a turn with a checkpoint too**, on its `<command-name>` record.
- **A turn a `<task-notification>` starts has no checkpoint.** Its edits are kept under the earlier typed prompt's
  snapshot, so restoring to "the last prompt before the line" would undo more than one turn.
- **Conversation to before the line, with files to the turn's start**, goes through in either order, but Claude then says
  it created a file that is gone. So Conversation and Code is not offered on such a line.

So Code Only sends the dry run and the restore with the uuid of the record that started the turn (`turnPrompt`), found
by following `parentUuid` (`logicalParentUuid` across a compact boundary), and never with an earlier prompt's. The local
logs (2.1.219 to 2.1.354) mark which records start a turn:

- A record that starts one has `turnOrigin` (`sdk`, `human`, `peer`, `task_notification`, `scheduled` for a wakeup,
  `system` for another session's idle notice) and `turnPosition`. A wakeup and an idle notice are `isMeta` records with
  no `origin` and no snapshot, so these fields are what tells that they start a turn.
- Records before about 2.1.281, and some later task notifications (up to 2.1.347), have neither. `promptSource: "system"`
  or a `wakeupSource` on a meta record then says the same: Claude Code sent it as a prompt, so it starts a turn with no
  checkpoint. No local log has a wakeup or idle notice without `turnOrigin`, so this is a guard, tested on made-up
  records. Of the local records that only go on with a turn (compact summaries, skill loads, reminders, a typed
  command's text), none carries either field. The logs hold no hook feedback record, so that one is not checked.
- With none of those fields, an `origin` other than `human` or the text itself (`<task-notification>`, `<bash-input>`,
  another session's message, an agent's report) says that no prompt started the turn. A meta record with nothing to
  go by goes on with the turn it follows. One such record was seen, the "Continue from where you left off." of a session
  resumed after its turn was cut off (2.1.220), and that does carry on the cut turn.
- A meta record that only goes with the turn it is in (a typed command's or skill's text, a reminder) has
  `turnCompanion: true`, or the `sourceToolUseID` of a skill Claude loaded.
- A compact summary carries the running turn's `turnOrigin` and `turnPosition`, but starts none.

A record whose parent is not in the log gives no `turnPrompt`, so no Code Only. Not probed: a dry run after a compact
inside the turn (the dry run decides what is offered), and a turn started by another session's message (none is offered).

### Background agents and shells still running at a rewind (SA-421)

Probed on `2.1.340` (native build, Windows), in throwaway folders under the temp folder: haiku, `--setting-sources
project --strict-mcp-config`, hooks off, `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1`, Chat here's stream-json flags
plus `--replay-user-messages`, and a `sleeper` agent from `--agents` that waits 30 s and then writes files. Turn 1
writes notes.txt = one, turn 2 overwrites it with two. Seven runs. Claude Code now blocks a subagent's plain `sleep N`
Bash call ("Blocked: standalone sleep"), so the wait was a `node -e setTimeout` call.

- **`rewind_conversation` stops background agents launched in the turns it cuts.** Right after the reply, stdout gets
  `task_updated` (killed), `task_notification` with status `stopped`, and `background_tasks_changed` without the agent.
  No turn follows, and **nothing is written to the main log**: no `<task-notification>`, no `enqueue`. The agent's own
  log ends with the harness's "[Request interrupted by user]" row, and its meta file says `"finished": true` (not
  `stoppedByUser`). Seen twice.
- **Background shells launched in the cut turns are not stopped.** One ran to its end, and its `<task-notification>`
  started a turn on the new branch, where Claude said it had not started it.
- **Agents launched in kept turns keep running.** Nothing shows on stdout at the rewind. The report lands on the new
  leaf (the notification's user record is parented on the kept entry) and Claude reads it in context.
- **Files.** The file restore happens at the request. An agent from a kept turn that writes afterwards wins: after a
  Conversation and Code rewind put notes.txt back to `one`, the agent wrote it 25 s later, and both its writes stayed.
  A write landing during the restore itself was not timed. `rewind_files` is not refused while a turn runs (it went
  through during Claude Code's own turn for a hand-back); `rewind_conversation` is (`turn_running`).
- **Stop, then rewind.** Stopping a background agent makes Claude Code run a turn by itself ("the sleeper agent has
  stopped"); a `rewind_conversation` sent straight after the stop is refused with reason `commands_queued`. Once that
  turn's `result` was in, the same rewind went through (and cut that turn too). Stopping an idle background shell
  starts no turn: a rewind 2 s later went through, and the queued notification was dropped.

What the extension does with it:

- `trackTasks` (`src/liveSessions.ts`) ends an agent whose launch record lies in a `rewound` marker's `cutUuid`
  subtree, since the main log never says so. Shells stay listed. So the Live notice, the confirm's count, the agent's
  Stop and its run's message box all treat it as ended, also after a rewind done in a terminal.
- The confirm splits the running tasks by whether their launch lies on the branch the rewind cuts
  (`tasksLaunchedFrom`, the same subtree rule): agents there are stopped by Claude Code, shells there keep running, and
  anything from before the prompt keeps running and reports to the rewound conversation. With cut-turn shells it
  offers **Stop Them and Rewind**: `stop_task` for each of those shells, a wait until nothing refuses a rewind, then
  the second button's rewind. A `commands_queued` or `turn_running` refusal is retried once, after the turn Claude Code
  runs by itself has ended (60 s at most). Tasks from kept turns are never stopped by it (the user's call).
