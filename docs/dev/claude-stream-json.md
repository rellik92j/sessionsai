# Claude Code's stream-json mode for a resumed multi-turn chat

Finding for SA-24, which decides how the in-view chat (SA-22, SA-25) is built. Nothing here ships in the extension.

**Tested against:** Claude Code `2.1.332`, the native `claude.exe` on Windows 11, Node 24, on 2026-11-25. Every run
used a throwaway folder and throwaway sessions, the `haiku` model, and `--setting-sources project` so the user's own
settings (a `defaultMode`, hooks) did not colour the results. The driver is
[`scripts/trial-claude-stream.mjs`](../../scripts/trial-claude-stream.mjs); the usage is in its header comment.

The examples below are real record shapes, cut down to the fields that matter, with synthetic text. Ids, paths and
token counts are placeholders. `…` marks fields left out.

The base command for everything below:

```
claude -p --resume <session-id> --input-format stream-json --output-format stream-json
       --include-partial-messages --verbose [--permission-prompt-tool stdio] [--permission-mode <mode>]
```

`-p` and `--verbose` are both required for stream-json output. Leave out `--resume` and the CLI starts a new session
(section 15).

## 1. A user turn on stdin, and several turns per process

One JSON object per line:

```json
{"type":"user","message":{"role":"user","content":"Read notes.txt and tell me its second word."},"parent_tool_use_id":null,"session_id":""}
```

`session_id` can be empty; the process already knows its session. `content` also takes an array of content blocks
(`[{"type":"text","text":"…"}]`), as the API does; section 12 sends text and image blocks that way.

**One process takes many turns.** Write the next user line after the previous turn's `result` and the process carries
on in the same session, with the conversation context intact. The process stays alive until stdin is closed. After
the last `result`, close stdin and it exits with code 0 in under half a second.

**Typing while Claude works is fine.** A second user line written while a turn is running is queued, not dropped and
not an error. When the turn is only streaming text, it runs as its own turn after the first, with its own `result`
(`result_index` 0, then 1). When the turn is in a tool call, the line joins the running turn instead and one reply
answers both (see the SA-135 paragraph below). Closing stdin straight after writing it still lets the queued turn
run. The first turn's `result` said `queued_turn_count: 0` even though a turn was waiting, so do not rely on that
field to know whether more is coming.

**The chat keeps its own queue (SA-117).** In the terminal, a prompt typed while Claude works reaches it once the
running tool calls finish, inside the same turn (the log records it as a `queued_command` attachment). Stream-json does
the same only while a tool call runs. During a text-only reply, the first probe found the second line running as a
turn of its own after the first, so writing a queued message to stdin early gets it to Claude no sooner than waiting
would. Once a line is written, the user can no longer edit or remove it, and an interrupt does not give it back (SA-135
below). The chat therefore keeps messages typed during a turn in its own queue and writes the next one after the
`result` (SA-117 lets the user edit or remove each one while it waits). The cost is that a message typed during a long
tool call waits for the turn to end, though stream-json would have delivered it at the next tool result.

**Send now writes one early, on the user's say (SA-136).** Queuing stays the default. Each queued bubble also has Send
now while a turn runs (`sendNow` in `src/claudeChat.ts`): that message leaves the chat's queue and goes to stdin at once,
and its bubble loses Edit and Remove. The chat then reads the two outcomes below by the line's replay. If the replay
comes before the `result` (after a `tool_result`), the turn took the line in, and the one `result` ends both. If no
replay has come by the `result`, the line runs as the next turn, so the chat stays busy and writes nothing queued until
that turn's `result`. If no `init` follows within 10 s, the chat takes the line as answered and drops its bubble at
once, so the next queued message's replay cannot land on it (SA-143); a late replay of the line names no bubble. A log read matches a sent
bubble to the `queued_command` attachment by its `source_uuid` (`claimLogged`, `forget`), so the prompt shows once.
That goes for every sent bubble, not only one sent with Send now (SA-534, section 1a).
Stop gives back the messages still queued but not a sent one, which runs next (but see section 4 for a Stop pressed when
nothing else is left to stop). A process that exits before taking it
in hands it back to the box, unless the log has it: its turn may have begun before its replay came.

`--replay-user-messages` echoes each user line back on stdout with `"isReplay":true` and the `uuid` the CLI gave it
in the session log. The echo comes late, just before the first assistant message, so show the user's bubble
immediately rather than waiting for it. The log has the prompt's record well before that, as the turn starts, and the
reply's own record may come only when the reply ends. So a log read in between finds the prompt logged while its
bubble has no uuid yet. The chat therefore also matches a sent bubble still without a uuid to the first user record
with the same text logged since it was sent (`claimLogged` in `src/claudeChat.ts`). It drops the bubble at that read,
and the later echo then names no other bubble. Before this, the prompt showed twice until the reply ended, in any Chat
here tab whenever the log was read in that gap.

**The log's record decides, not the echo (SA-195).** A bubble the echo gave a uuid is dropped once the log has that
uuid. In every probe here (2.1.332 and 2.1.333, new and resumed sessions, with hooks, Auto, and a turn of five tool
calls) the echo's `uuid` was the record's. A user on another machine still saw every prompt of a new session's chat
again below each later reply, as plain pending bubbles, while the replies themselves were dropped. Nothing but an echo
uuid the log does not have leaves a sent prompt pending past its turn and drops the reply, so a sent bubble whose uuid
the log does not have is matched by its text as above. The text matched is the one typed or the one the echo carried:
a message that starts with a skill or command is logged and echoed as
`<command-message>name</command-message>\n<command-name>/name</command-name>\n<command-args>…</command-args>` (no args
tag when there are none), with the skill's text after it as an `isMeta` user record, so its typed text matches nothing.
Once the prompt's turn has ended and the log still lacks the echo's uuid, a line in the SessionsAI Chat output channel
says so; a read that only came before the record was written says nothing. The e2e stand-in does this on purpose for a
message with "unlogged replay" in it.

```json
{"type":"user","message":{"role":"user","content":"Say ok."},"session_id":"<session-id>","parent_tool_use_id":null,"uuid":"<uuid>","timestamp":"…","isReplay":true}
```

**A line written during a tool call does reach Claude mid-turn (SA-135).** Probed again on 2026-11-29 with Claude
Code `2.1.332` (the version above, still the installed one), `haiku`, a new throwaway session per run, and
`--replay-user-messages`. Whether a second line joins the running turn depends on what the turn is doing when it
arrives. The earlier probe only covered a reply with no tool call in it.

- **While a tool call runs, the line joins the turn.** The first prompt ran `sleep 15` through Bash, and the second
  line was written 3 s into the sleep. When the tool result came back, the CLI added the line to the turn's next API
  call, and one reply answered both prompts. There was a single `result` (`result_index` 0, `num_turns` 2,
  `queued_turn_count` 0). The line's `isReplay` echo came straight after the `tool_result` event, not when the line
  was written. The log records it as it does a prompt typed mid-turn in the terminal: a `queue-operation` `enqueue`
  when it is written, then after the tool result an `attachment` of type `queued_command` (`prompt`, `commandMode:
  "prompt"`, `source_uuid` = the echo's `uuid`, `delivery_id`, `rowSource: "local"`, the enqueue `timestamp`, and no
  `origin`), then a `queue-operation` `remove`. No `user` record is written for it. `parseQueuedPrompt` in
  `src/sessionParser.ts` already reads that attachment as a prompt.
- **A line with an image is logged as its block list (SA-143).** Probed on 2026-11-29 with the same `2.1.332`,
  `haiku` and a throwaway session: the first prompt ran `sleep 12`, and 3 s in a line went in whose `content` was a
  text block and a base64 PNG block. It joined the turn as above, and its replay carried both blocks. In the log, the
  `queued_command` attachment's `prompt` is that list as written, not a string, and the record also has
  `"renderedRole":"system"`. The `enqueue` before it has no `content`, and the `remove` after it has the text only
  (`reason: "absorbed_mid_turn"`, `commandUuid` = the replay's `uuid`, `deliveryId`):

  ```json
  {"type":"queue-operation","operation":"enqueue","timestamp":"…","sessionId":"<session-id>"}
  {"parentUuid":"<tool-result-uuid>","isSidechain":false,"attachment":{"type":"queued_command","prompt":[{"type":"text","text":"Also, what colour is this?"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"…"}}],"source_uuid":"<replay-uuid>","delivery_id":"<id>","commandMode":"prompt","rowSource":"local","timestamp":"…"},"type":"attachment","uuid":"<uuid>","renderedRole":"system",…}
  {"type":"queue-operation","operation":"remove","timestamp":"…","content":"Also, what colour is this?","reason":"absorbed_mid_turn","commandUuid":"<replay-uuid>","deliveryId":"<id>",…}
  ```

  The parser reads the text and images of a block-list `prompt` as it does a user record's, and the transcript
  draws the images from the attachment's line (fixture `test/fixtures/claude-code/send-now-image.jsonl`).
- **While the reply is only text, the line is a turn of its own.** Written while the first reply streamed, it ran
  after that turn's `result`, with its own `system`/`init` and its own `result` (`result_index` 1). This is the case
  the earlier probe saw.
- **An interrupt does not give the line back.** With a line written during the tool call, the interrupt's reply said
  `still_queued: []`. The turn ended as interrupted, and the queued line then ran as the next turn anyway.

**Lines that wait together run together (SA-529).** Probed on 2026-12-23 with Claude Code `2.1.354`, `haiku`, throwaway
sessions, and two or three lines written while a turn ran. Most cases were run once.

| Written while a turn runs | What runs | Replays |
|---|---|---|
| Two or three ordinary messages, during a text-only reply | One turn, for all of them | One, with one `uuid` and one `user` record: the texts in the order written, joined by a line break |
| The same, with images or editor context | One turn | One block list: each message's blocks in turn, with a line break at the end of a message's last block when that is text (its editor context, or its text with none), and none when it is an image |
| A skill or command next to an ordinary message, or two commands | A turn each, in the order written | One each. A command's is its tags (see SA-195 above) |
| An unknown `/name`, or a `client_composed` line, next to an ordinary message | A turn each, in the order written | One each, as written |
| `/context`, then an ordinary message | A turn each | None for `/context`, one for the other |
| Two ordinary messages, during a tool call | Both join the running turn | One each, after the tool result |
| A command, then an ordinary message, during a tool call | The ordinary one joins the running turn, and the command runs after it | One each, the ordinary one's first |

So neither the order written nor the text alone says which message a replay is of. The chat takes a command's tags for the
message typed with that name and those arguments (a plugin's skill may be typed without its plugin's name). It takes any
other text for the first messages, in the order written, whose texts make up all of it. They all get the replay's
`uuid`. A log read before the replay matches a record the same way, a command's by its tags too. A text that matches
nothing is taken for the message sent the ordinary way, never for one sent with Send now. When the process dies, the
chat gives back each message sent with Send now that no replay or record has named. That can include one that ran with
no replay, such as `/context`, when the log does not have its record yet. A message sent the ordinary way comes back too
when it never ran: no turn had begun since it was written, or it waited behind a turn of Claude Code's own (section 1a).

So a line written mid-turn reaches Claude at the next tool-result boundary inside the turn if there is one, and
after the `result` otherwise. Writing a queued message early would get it to Claude sooner during tool work. Once it
is written, neither the chat nor an interrupt can take it back, which is why the chat holds its queue itself (above).
The SA-135 and SA-143 probes used Claude Code `2.1.332`; a newer CLI that delivers lines differently would need
probing again.

## 1a. Subagent hand-backs and background tasks (SA-233)

Probed on 2026-12-03 with Claude Code `2.1.336`, `haiku` for the main thread, a custom agent from `--agents` (Bash
and Read, `opus`), `--permission-mode auto`, `--replay-user-messages`, and a throwaway folder and sessions. In auto
mode a subagent reports through the **SubagentHandback** tool rather than its last text, as the orchestrator's
workers do; in the three runs without `--permission-mode auto` it did not. Seven runs, each one turn plus whatever
Claude Code ran by itself afterwards.

**A foreground subagent's report comes back as a message Claude Code puts in itself.** With `run_in_background: false`
the Agent call is an ordinary tool call: the turn stays open until the subagent is done, however long that takes. The
subagent's own events carry `parent_tool_use_id` (the Agent call's id), and so does a `tool_progress` heartbeat every
30 s; `system` events `task_started`, `task_progress`, `task_updated`, `task_notification` and
`background_tasks_changed` come with none. When the subagent calls SubagentHandback, the main thread gets, in order:

1. the Agent call's `tool_result`, which only points at the report ("This agent's report was delivered to you as a
   message from …"), with `tool_use_result.handback: "send"`;
2. the replay of each line the chat wrote meanwhile (Send now, section 1), as usual;
3. the report, as a replayed user message with `isSynthetic: true` and an `origin` of kind `peer`:

```json
{"type":"user","message":{"role":"user","content":"<agent-message from=\"<agent-id>\">\n[Subagent hand-back] The text below is the final report of a subagent … The report follows:\n  <report>\n</agent-message>"},"session_id":"<session-id>","parent_tool_use_id":null,"uuid":"<uuid>","timestamp":"…","isReplay":true,"isSynthetic":true,"origin":{"kind":"peer","from":"<agent-id>","senderTaskId":"<agent-id>","body":"…","handback":true,"handbackReportText":"<report>","name":"<agent type>","handbackToolUseId":"toolu_…"}}
```

Then the turn goes on (more tool calls, a reply) and ends with **one** `result`. Nothing in between looks like a turn's
end: no `result`, no `init`. The log has the report as a `queued_command` attachment with the same `origin` (its
`source_uuid` is the replay's `uuid`, as for Send now), between a `queue-operation` `enqueue` and a `remove` with
`reason: "absorbed_mid_turn"`. No log record has the replay's `uuid` as its own.

A background task the subagent started (`run_in_background` on its Bash call) reports to the subagent, not the main
thread: the main log gets an `enqueue` and an `absorbed_mid_turn` `remove` for its `<task-notification>`, and stdout
only a `system` `task_notification` with `owned_by_subagent: true`.

**A background agent's report starts a turn of its own.** With `run_in_background: true` the Agent call's result says
"Async agent launched successfully." at once and the turn ends. When the agent hands back, Claude Code, its stdin still
open, runs a turn nobody wrote to stdin: `system` `task_notification` (with `handback: "send"`), then `init`, the
report's replay as above but starting "Another Claude session sent a message:\n<agent-message …", the reply, and a
`result` with the next `result_index`. A task notification can start such a turn too, with no replay at all. In one
run an `init` and a `result` with nothing between them followed.

**A background agent can wait for the user when the turn is over.** Its permission request, or a fork's question, stays
open however many turns end meanwhile, and the agent hangs until it is answered (section 6, "A subagent's request").

**What the chat does with this.**

- A replay with `isSynthetic`, or an `origin` whose kind is not `human`, is none of the chat's messages
  (`ownReplay` in `src/claudeChat.ts`). It names no bubble. Only a replay with neither field is judged by its text
  (starting with `<agent-message` or `<task-notification>`), and a text the chat sent and has not seen replayed yet is
  still its own, so a message the user typed with such a tag pasted at its start keeps its bubble.
  Before, it took the first bubble without a uuid, which mid-turn is a queued one: that message lost its **queued**
  pill and its Edit and Remove while still waiting in the chat's queue, and its bubble never left the pending part,
  since no log record has the report's uuid.
- An `init` while the chat is idle counts the turn as running, whatever started it (before, only with Remote Control
  on, section 10). So Stop shows, and a message typed meanwhile is queued behind it, not written into it.
- A message the chat writes just as such a turn starts runs after it, as its own turn, also when that turn was stopped
  or failed (below). A `result` whose turn replayed only Claude Code's own message, and not the one the chat sent, is
  that other turn's. The chat stays busy, as it does for Send now, until the message's own `result`, or until no `init`
  has come within 10 s. If Stop was pressed meanwhile, the message's turn is stopped as it begins (section 4). When the
  end of the log (`src/logTail.ts`) has the message as a `queued_command`, that turn took it in though its replay never
  came, and nothing is left to wait for. A `user` record of the message there is no such sign: its own turn has then
  begun before this `result` was read.
- A `result` with no replay at all can be a local command's, so the chat's own, or a task notification's turn's. The
  chat then reads the end of the log too: the turn is Claude Code's own when the log has that turn's prompt and no record
  of the message. With neither there yet, or no log to read, the turn is the chat's.
- When the process dies, or the chat is ended, a message that never ran comes back to the box (`takeBackWaiting`, SA-533).
  A record of it in the log, a `user` or a `queued_command` one, means that it was taken in, and it stays out of the box.
  Otherwise, a process that has begun no turn since the message was written never got to it (below, SA-576). If one has
  begun, it can be such a turn, with the message behind it: its replays tell, or the turn that has just ended. Where they
  don't, the log does: no record of the message means it never ran. For a message that starts with `/`, the log must also
  have the prompt of Claude Code's own turn, since `/context` is logged late. An image sent with no text is known by a
  record with no text either and the same image data (all of the message's images, in their order), dated no earlier
  than the image was sent, and one record counts for one message. That the log has no such record is not taken to say
  that the image never ran.
- When such a turn has a tool call, it can take in, at the tool result, a message sent the ordinary way. The log then
  has the message only as a `queued_command`, as for Send now (section 1). Its bubble goes at the first log read after
  its replay that has that record by its `source_uuid` (`inLog`, SA-534). It is never matched by text, since the record
  can be another message's. Probed only in turns the chat started, not in one of Claude Code's own.
- A replay whose text is no sent message's gives its uuid to the ordinary message that waits, as a guess (`user`). Such
  a bubble does not go by a `source_uuid`, since that record can be of a message from elsewhere, taken in while the
  chat's own still waits. It goes by a record's own `uuid`, or by a `user` record with its text, and the guess ends
  there. If the turn takes it in as well, it has no such record, and it stays on screen below its logged copy.
- **A limit that stays:** a message from elsewhere (Remote Control, for example) with the same text as a waiting one, or
  the same image and no text, can't be told from the chat's own. If such a turn takes it in and it is replayed as the
  chat's are, its `queued_command` drops the waiting bubble, which until SA-534 only a `user` record did. Whether a
  message from Remote Control is replayed that way is unknown (section 10).

**A message behind such a turn (SA-533).** Probed on 2026-12-23 with Claude Code `2.1.357`, `haiku`, the chat's flags plus
`--setting-sources project`, and a throwaway folder and sessions: two runs. Each had two `sleep 6` Bash calls with
`run_in_background: true`, and a message written the moment the notification's own turn sent its `init`.

| Claude Code's own turn | What the waiting message did |
|---|---|
| Ended by itself | Ran next: its `init` 0.1 s after the `result` |
| Interrupted 40 ms after its `init`, before any text | Ran next, `init` 0.3 s after |
| Interrupted 1.3 s after its `init`, mid-reply | Ran next, `init` 15 ms after |
| Process killed 0.3 s after its `init` | Never ran. The log has a `queue-operation` `enqueue` for it and no `user` record |

- **A task notification's turn had no replay,** also in the two that got as far as reply text. Nothing on stdout between
  its `init` and its `result` then says whose turn it is.
- **Its prompt is a `user` record with an `origin`,** timestamped before the turn's `init`:

  ```json
  {"type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>…</task-id>\n…</task-notification>"},"origin":{"kind":"task-notification","producer":"session-task","runId":"…"},"uuid":"<uuid>","timestamp":"…"}
  ```

- **A record reaches the file 80 to 450 ms after its timestamp.** The file did not have it at the `init`. So a log read
  at a quick turn's `result` may find neither its prompt nor anything else of it.
- **`/context` does leave a record,** `<command-name>/context</command-name>` and then its message and args tags, with no
  replay. Its `result` comes about 2 ms after its `init`, before that record is in the file.

**What says that a turn has begun (SA-576, SA-653).** Only a line of a turn does (`beginsTurn` in `src/claudeChat.ts`): its
`init`, which opens every turn (section 2), or an `assistant`, `user`, `result` or `stream_event` line with no
`parent_tool_use_id`. The replies to the chat's own requests (`initialize`, `get_settings`, `interrupt`, `remote_control`,
`get_usage`, `set_model`, `apply_flag_settings`), hook events, `commands_changed` and lines that are not JSON can all come
before Claude Code gets to the message, so a process that dies after only those gives it back. The chat decides at the
exit, not when it is ended, since Claude Code still runs what it has read after stdin closes. These cases can't be told
apart for certain:

| When the process is gone | What the chat does |
|---|---|
| No `init` since the message, and no log to read (a new session's tab has none before its first `init`) | Gives it back |
| `init`, and a log with no record of the message | Gives it back: the session doesn't have it |
| `init`, no replay, and no log that can tell: none to read, no record of an image sent with no text, or neither a record of a message that starts with `/` nor the prompt of a turn of Claude Code's own | Takes it to have run |
| `init` was printed, but the chat had not read it when the exit came, and no log can tell (below) | Gives it back **though its turn had begun**. Node can deliver a process's last output after its `exit`: with a real Node child on Windows, in 3 of 30 runs with the parent busy for 200 ms, and in none of 30 with it idle |
| The exit is never reported, even after the kill | Gives it back, though the process may still run it |
| A message sent with Send now, no replay, and no log to read | Gives it back: it may still have been waiting |

A log that can be read does not always tell. In these cases a message comes back **though the log has it**. One sent the
ordinary way does so only when no `init` was read since it was sent, or the last one was of a turn of Claude Code's own.
One sent with Send now also does after its own `init`, until a replay names it:

| Case | Why the log does not tell |
|---|---|
| The record is beyond the end of the log that is read, at most 4 MiB (`src/logTail.ts`) | A message can carry 25 MB of images. One line longer than 4 MiB is enough: the log then counts as one that can't be read |
| An image sent with no text was scaled down by Claude Code (section 12) | The record has other image data than the message. As far as is known, a small one is logged as it was sent |
| An image sent with no text ran as one turn with other messages: beside one with text the image comes back, and of two images alone both do | Their one record has all their blocks, and nothing in it says that the image was a message of its own. Their one replay names only the message with text, or the first of the images, so an image sent with Send now comes back even after it was read |
| The next image sent with no text after two that ran as one turn, when it was sent with Send now, even after its replay was read | The second of the two is still without a replay, and takes this one's: a replay with no text goes to the first image alone still open (SA-683) |
| The same message was sent twice, the first one ran and was replayed, and its record is before the part of the log that is read | With no log read in between, the first one's bubble takes the second one's record |
| The same image with no text, or the same message that starts with `/`, was sent twice, and the first time the process died after its `init` | As in the row above. That bubble also takes the replay of the next image alone, even a different one, which then comes back as in the fourth row (SA-683) |

The rule goes this way on purpose: a message in both places can be seen and deleted, and one in neither is lost.
Until it compared the image data, any image alone in the log could keep one that never ran out of the box.

**A repeated message that never ran can stay out of the box.** One sent with Send now is taken as answered after the 10 s
wait, and is logged only after the same text or the same image was sent again. If the second one then never runs, it does
not come back, since the first one's record counts as its own. The log has the same message once.

**A scaled-down image sent with no text shows twice for a short time,** logged and pending: from the first log read after
its record to the first one after its replay, which comes just before the first assistant message. Letting its bubble go by
any record of an image alone could lose another image (SA-684).

A UserPromptSubmit hook runs before `init`. When the process dies between the two, the message comes back though the
user's hook has run.

**Seen with Claude Code itself.** Seven `haiku` turns on 2026-12-28 with Claude Code `2.1.357` on Windows, each a plain
message in a new session unless the table says otherwise, sent by the chat's own code, with a reader on the log. Times are
from the start of the process.

| Run | What happened | In the box | In the log |
|---|---|---|---|
| Stop It Now at 0.3 s | The turn began after stdin had closed: `init` at 3.1 s, replay at 3.3 s, killed at 3.4 s | no | yes |
| Stop It Now at 1 s | Two control replies and no `init`, killed at 4.1 s | **yes, once** | no |
| Stop It Now at 2.5 s | `init` at 3.4 s, replay, stopped `result`, exit by itself | no | yes |
| Killed at `init` | No replay | **yes, once** | no |
| Killed at `init`, a `/` skill | No replay | no | no |
| Stop at `init` | Replay, then a stopped `result` | no | yes |
| Stop 40 ms after `init` | Replay, then a stopped `result` | no | yes |

- **The skill is the one message that was in neither.** That is the third row of the table before this one: the log lacked
  its record at that moment just as it lacked the plain message's, but a command's missing record is not taken to say
  anything.
- **A turn that was stopped left a replay and a record,** all three times.
- **At the `init` the file had the prompt's record in one run of six,** the last one.

The other cases of this part, all those of an image sent with no text among them, were run only with a fake process.

## 1b. A message for a running subagent, and stopping one (SA-279, SA-280)

Probed on 2026-12-04 with Claude Code `2.1.337`, the native `claude.exe` on Windows, `haiku`,
`--setting-sources project`, `--replay-user-messages`, `initialize` sent first, and a custom agent from `--agents`
(`sleeper`, Bash only) that runs `sleep 10` three times and quotes every message that reached it. Five runs in a
throwaway folder, about $0.03 in all, plus one run of one turn for `client_composed` below.

**Claude Code takes no message addressed to a subagent.** Nothing in its control requests delivers text to a task or
an agent. The closest are `stop_task` (below), `background_tasks` (moves a foreground task to the background, as
Ctrl+B does), `get_task_output` and `cancel_async_message`; the peer-message ones (`set_peer_delivery`,
`decide_held_peer_message`) are about messages from other sessions. The user message's own fields route nothing:

| What was written to stdin, 6 s into a subagent's run | What happened |
|---|---|
| A user line with `parent_tool_use_id` set to the Agent call's id | Not routed. The subagent said it got no message. The line was replayed on the main thread right after the Agent call's `tool_result`, and the main session answered it. |
| A user line with `agent_id` set to the subagent's `task_id` | The same. The main session then called `SendMessage {to: <task_id>}` on its own, which resumed the finished subagent: a new `task_started` whose `tool_use_id` is the SendMessage call, and a second `result`. |

`agent_id` on a user message is output only in the schema ("ID of the subagent that produced this message"). The
terminal's own agent view appears to have a direct path (a message queued to the agent with an `origin` of kind
`human`), which stream-json does not reach. Not checked in a terminal.

**The main session can pass one on with SendMessage, to a background subagent.** The `task_id` in `task_started` is
the agent id (the `agent-<id>.jsonl` log's). With the agent started with `run_in_background: true` and the turn over,
a plain user turn asking the main session to "send this to agent <task_id> with SendMessage, word for word" ran one
short turn (a ToolSearch for SendMessage, then `SendMessage {to, message, summary}`, about 3.5 s and its own
`result`). The tool's result: "Message queued for delivery to <agent> at its next tool round." The subagent took it in
at its next tool round, in the same run, and quoted it. Its own log has it as:

```json
{"parentUuid":"<uuid>","isSidechain":true,"agentId":"<agent-id>","attachment":{"type":"queued_command","prompt":"<the message>","source_uuid":"<uuid>","origin":{"kind":"coordinator"},"isMeta":true,"reminderId":"<hex>"},"type":"attachment","uuid":"<uuid>","timestamp":"…","rendered":[{"content":"<system-reminder id=\"<hex>\">\nThe coordinator sent a message while you were working:\n<the message>\n\nAddress this before completing your current task.\n</system-reminder id=\"<hex>\">"}],"renderedRole":"system","…":"…"}
```

with no `commandMode`. What the subagent wrote after it is ordinary sidechain records in the same log, and on stdout
events with `parent_tool_use_id` set to the original Agent call and `agent_id` to the task id. A **foreground**
subagent cannot be reached this way: the main session is inside the Agent call until the subagent ends, so a turn
written meanwhile runs only after that, as in the first two rows. The meta file beside the run's log says which it
is: `"requestShape":"background"` or `"foreground"`, and `"finished":true` (or `"stoppedByUser":true`) once it has
ended.

**`client_composed` on the user line.** `{"type":"user",…,"client_composed":true}` makes Claude Code deliver the text
as written: no slash command is run (a turn starting `/help` was answered as text), and no `@path` is expanded. The
log has it as an ordinary user record (with `queueSkipSlashCommands` and `queueSkipAttachments`), not a meta one, and
the replay carries its `uuid` as usual, so the chat's bubble for it goes once the log has it. The schema also says the
context Claude Code normally attaches at the start of a turn is skipped for it.

**Stopping one subagent: `stop_task`.**

```json
{"type":"control_request","request_id":"<id>","request":{"subtype":"stop_task","task_id":"<the task_id from task_started>"}}
```

Within about 20 ms: `system` `task_updated`, `system` `task_notification` with `status: "stopped"`, then a
`control_response` success with `{}`. A Bash call the subagent was running is stopped too (its own `task_notification`
says `stopped`, with `owned_by_subagent: true`). For a foreground subagent the Agent call's `tool_result` is
"[Request interrupted by user for tool use]" and the main session's turn carries on, ending with an ordinary
`result`; the process stays up. For a background one, `background_tasks_changed` drops it and the main session runs a
turn by itself to say it was stopped.

More probes on 2026-12-04 (SA-280, the same setup, a `boss` agent that runs `sleeper` in the foreground; about $0.03):

- **`perTaskStopAffordance`.** The `initialize` schema: a consumer that declares it renders a per-task stop control
  wired to `stop_task`; an `interrupt` then spares running background agents and shells (Stop only aborts the turn).
  Without it, an `interrupt` kills them (`task_updated` `killed`, `task_notification` `stopped`). The first client to
  attach decides. The chat does not declare it (the user's choice), so its **Stop** still ends background agents.
- **Nested.** A subagent's own subagent has `parent_task_id` and `spawn_depth: 2` in its `task_started`, and
  `parentAgentId` and `spawnDepth: 2` in its meta file; its log sits flat in the same `subagents/` folder. `stop_task`
  on it stops only it: in its parent's log the call's result is "[Request interrupted by user for tool use]", and the
  parent carries on. `stop_task` on the parent stops the child too.
- **An unknown id.** `stop_task` answers success `{}` all the same. Only a `task_notification` for the id says a stop
  happened.
- **The logs.** The stopped run's meta file has `"stoppedByUser": true` in place of `"finished": true` (a child stopped
  with its parent has neither). Its own log ends with the call it was in declined (`toolDenialKind: "user-rejected"`),
  a `prompt_snapshot` attachment, and a user record "[Request interrupted by user for tool use]" with
  `rowSource: "harness"`. In the main log, a foreground run's Agent call has that text as its result
  (`toolDenialKind: "interrupted"`); a background run gets a `queue-operation` `enqueue` and a user record
  `<task-notification>` with `<status>killed</status>` and "was stopped by user", with `origin.kind`
  `task-notification`, and the turn Claude Code runs for it follows.

**What the chat does with this (SA-280).** A running subagent has a Stop on its card, its Session details row, its Live
notice line and its run's tab, while a Claude Code chat with the session has its process up in this window
(`stopBlock` in `src/runMessage.ts`). A modal asks first. `ClaudeChat.stopTask` writes `stop_task` with the agent id
and resolves `stopped` only on that id's `task_notification` (`stopped` or `killed`), or `not-running` after 5 s or
when the process exits. The page shows "stopped" only from the logs: `ProgressTracker` (`src/subagentProgress.ts`)
ends a run at the harness row, and `parseSubagentRun` and `parseTranscript` mark a run stopped from the meta flag, the
row, or the foreground call's result, and drop whatever it last wrote as its reply.

**Stopping a background shell (SA-294).** Probed on 2026-12-04 and again on 2026-12-05 (2.1.337, native `claude.exe`
on Windows, haiku, a throwaway folder, `--setting-sources project`; once with `perTaskStopAffordance` declared and once
without, as the chat runs; about $0.015 together). The results were the same both times.

- **The id.** A Bash call with `run_in_background: true` gets `system` `task_started` with `task_type: "local_bash"`,
  `is_backgrounded: true` and a `task_id` like `bhxqfgix5`, the same id as the result's `toolUseResult.backgroundTaskId`
  in the log. A foreground Bash call gets a `task_started` too, with `is_backgrounded: false`.
- **Mid-turn.** `stop_task` with that id: within about 80 ms `task_updated` (`status: killed`), `task_notification`
  (`status: "stopped"`, `summary` the call's description), `background_tasks_changed` with the shells left, and the
  success reply. Only that shell's process ends; other background shells and the foreground call that was running go
  on, and so does the turn. The model gets the notification with its next tool result.
- **Idle.** The same four events in about 10 ms, and **no turn follows** (unlike a background agent's stop). The
  notification waits in the queue for the next prompt.
- **The log.** At once, a `queue-operation` `enqueue` whose `content` is a `<task-notification>` with `<task-id>`,
  `<tool-use-id>`, `<status>killed</status>` and `<summary>Task "<description>" was stopped by the user or by the app
  connected to this session</summary>`. Mid-turn, once the running tool call ends, a `queued_command` attachment
  (`commandMode: "task-notification"`) with the same text, then a `queue-operation` `remove`
  (`reason: "absorbed_mid_turn"`). Idle, nothing more until the next prompt. No `system` record or tool result.
- **With `perTaskStopAffordance`**, an `interrupt` mid-turn left a background shell running.

**What the chat does with this (SA-294).** `trackTasks` (`src/liveSessions.ts`) also reads a task notification from the
`enqueue`, so a shell stopped while the session is idle leaves the Live notice at once rather than at the next prompt.
A running shell's notice line has a Stop while a Claude Code chat with the session has its process up in this window. A
modal names the shell and its command first; `ClaudeChat.stopTask` sends the shell's task id, as for a subagent.

**What the chat does with this (SA-279).** A subagent run's tab has a message box of its own. It can send only when
the run's own log has not ended (and, for a background run, the main session still lists it), a Claude Code chat with
the session has its process up in this window, and the run was started in the background (the main session's log
says so, else the meta file's `requestShape`). Otherwise it is disabled and says which of the three is missing
(`runMessageBlock` in `src/runMessage.ts`). A message sent goes to that chat as a client-composed turn
(`relayPrompt` and `ClaudeChat.sendToSubagent` in `src/claudeChat.ts`): an instruction to pass it on with
SendMessage, word for word, to the agent id, and the text inside a `<message-for-subagent>` tag. It is queued behind
a running turn like a typed message. The run's transcript shows the `queued_command` above as a prompt marked
"passed on mid-run". The relay depends on the main session's model doing as asked; in the probe it did.

**A message relayed by another process (SA-305).** Probed on 2026-12-05 (2.1.337, native `claude.exe` on Windows,
haiku, a throwaway folder, `--setting-sources project`, `--permission-prompt-tool stdio`, the chat's flags plus
`--agents` with a `sleeper` that runs `sleep 15` four times and quotes every message that reached it; about $0.02).
Process A started the sleeper in the background and ended its turn. Two seconds later process B started with
`--resume` on the same session, as Chat here does after Chat Anyway, and was sent the chat's `relayPrompt` naming A's
agent id as a `client_composed` turn.

- At start-up, before any turn, B emits `task_notification` `status: "stopped"` for A's agent ("Background agent …
  didn't finish before the previous session ended") and writes the same into the shared main log as a
  `queue-operation` `enqueue` `<task-notification>` with `<status>stopped</status>`, though A's copy is still running.
- B's model calls `SendMessage {to: <id>}`. Nothing errors and nothing is dropped: the result is
  `{"success":true,"message":"Resuming agent …","resumedAgentId":…}`, and B emits a new `task_started` for the same
  id. **B starts a second copy of the subagent from its log**, which redoes the work while A's copy goes on. Only B's
  copy gets the message; both copies report back to their own main process.
- Both copies append to the same `subagents/agent-<id>.jsonl`, interleaved.

So a message passed on by a process that does not run the subagent duplicates it, with every side effect it has. A
run's box (`runMessageBlock`) is therefore off while another process has the session open (`liveElsewhere`), even
with a chat here, and says so; the run's Stop (`stopBlock`) gives the same reason, since `stop_task` from here cannot
reach a run in another process either. A press of either is checked again against the same rule, the Stop after its
confirm too.

### How a subagent's own log ends (SA-899)

A run's log holds what the agent says on its way as well as its reply, in the same kind of record. Its last text is the
reply only if the agent ended its turn with it. Checked on 2026-12-31 with 2.1.358 on Windows, against a stand-in for the
API, with [`scripts/check-unfinished-agents-notice.mjs`](../../scripts/check-unfinished-agents-notice.mjs). "The session's
log" is the last notice about a background run there.

| How it ended | The end of its own log | Its meta file | The session's log | Its card |
|---|---|---|---|---|
| It replied | a message with text, no tool call, `stop_reason: "end_turn"` | `finished` | `Agent "…" finished` | The reply |
| It handed back (section 1a) | a SubagentHandback call | `finished` | the report, as a message of its own | The reply, where it arrived |
| It reached its turn limit | a tool result | `finished` | `finished` | Its last words, as Claude Code reports them |
| The API failed | a synthetic message with `isApiErrorMessage`, `stop_reason: "stop_sequence"` | neither | `failed` | "The subagent failed: …" |
| It was stopped (section 1b) | `[Request interrupted by user]` | `stoppedByUser` | `killed` | Stopped |
| It waits on background work of its own | a message as for a reply | `finished` | `is waiting on its own background work` | Waiting, while a process runs it |
| Its process ended | anything: a tool call, a tool result, its prompt alone | neither | nothing, or the next start's notice (section 3) | It didn't finish |

- **A turn has ended** when its last message has no tool call and its `stop_reason` is `end_turn` or `stop_sequence`
  (`endsTurn` in `src/sessionParser.ts`). The text and the tool call of one message are two records with the same
  `message.id`, and a process can end between them: then the text has `tool_use` and no call follows.
- **After `max_tokens`, `model_context_window_exceeded` and `refusal` the run goes on.** Claude Code adds an `isMeta` user
  record that asks the model to go on. After about three replies that hit the output limit it gives up, with an API error
  as above and the notice `failed`. `pause_turn` did end the run, with `finished` in the meta file, so its text shows
  through that.
- **`null` is a message still being written**, or one cut off there. In about 2,000 runs' logs each text with `null` had a
  tool call of the same message after it, or nothing. Older versions logged no `stop_reason`, or `null` for every message:
  a log with no other value is judged by the tool calls alone.
- **A message that is still being streamed isn't in the log at all**, also not after a kill.
- **A run can go on after its end:** it is sent a message (section 1b), or its own background work ends and Claude Code
  wakes it, with a user record whose `origin` is `{"kind":"task-notification"}`. An earlier reply is still one when the run
  is cut off after that. What it said before it was woken is not: it only waited. The next start's notice does not name an
  agent that waits.
- **Just after it was woken** an agent's log has that record and nothing else new, until the first block of its answer is
  complete. Its own log alone then still looks ended (`woken` in `src/subagentProgress.ts`), and `finished` is gone from its
  meta file. `settleWaiting` no longer lists it, so the page keeps it apart (`wokenTasks`) and its card says that it works,
  or didn't finish. This takes the `toolUseResult` of the call that started the background work. Logs of `-p` and the
  desktop app mostly lack it in an agent's own log: there the card goes on saying that the agent waits until its first
  record after the wake-up. That corrects itself, and a cut-off one says that it didn't finish either way.
- **Older versions don't write `finished`.** Checked with 2.1.296: at its turn limit, a run's own files look like those of
  one that was cut off after a tool. Only the session's log tells: a `completed` notice ("stopped at its 2-turn limit
  (partial result; …)"), or the result of the call that waited for it (`TaskTracker.completed`). Its last words are then
  its reply. Not if the run was sent a message or resumed since, nor if it did anything after the notice: 2.1.296 says
  `finished` of an agent that waits too, and has no other notice for that.

Whether a run without a reply works, waits or was cut off is not in its log. The card says so from the session's log and
from the processes that hold the session (`launchState` in `src/transcriptPanel.ts`): a run that the session's log has no
end for works or waits while a process that may have launched it is open, and was cut off when none is. Until Claude Code's
list of processes has been read, the card says none of this and shows no reply. The shapes are in
`test/fixtures/claude-agent-ends/`.

## 2. The stdout events

Every stdout line is one JSON object with a `type`. Every type below except `control_response` carries
`session_id`. A turn looks like this (stream events in brackets):

```
system/init → system/status → [message_start → content_block_start → content_block_delta… → ]
assistant → [content_block_stop → message_delta → message_stop] → rate_limit_event → result
```

Tool calls add a `user` event with the `tool_result` and then a second API round inside the same turn.

**`system`/`init` comes at the start of every turn**, not once per process. It reports `model`, `permissionMode`,
`tools`, `claude_code_version`, `cwd`, and more.

```json
{"type":"system","subtype":"init","session_id":"<session-id>","model":"claude-haiku-…","permissionMode":"default","tools":["Bash","Edit","Read","…"],"claude_code_version":"2.1.332","cwd":"…", "…":"…"}
```

**Partial text chunk:** a `stream_event` wrapping the API's raw event. Text arrives as `text_delta`, tool input as
`input_json_delta`, and thinking as `thinking_delta` (with `thinking` empty and only an `estimated_tokens` count;
the CLI also sends `system`/`thinking_tokens` events alongside).

```json
{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"The second word in "}},"session_id":"<session-id>","parent_tool_use_id":null,"uuid":"<uuid>","api_message_id":"msg_…"}
```

**Finished assistant message:** an `assistant` event. There is **one per content block**, not one per API message,
so a reply with thinking and then text arrives as two `assistant` events with the same `message.id`. Group by
`message.id`. Each one arrives just before that block's `content_block_stop`.

```json
{"type":"assistant","message":{"id":"msg_…","role":"assistant","model":"claude-haiku-…","content":[{"type":"text","text":"The second word is beta."}],"usage":{"…":"…"}},"parent_tool_use_id":null,"session_id":"<session-id>","uuid":"<uuid>","timestamp":"…"}
```

**Tool call:** an `assistant` event whose content block is `tool_use` (preceded by a `content_block_start` stream
event carrying the tool name, so the UI can show the call before its input has streamed).

```json
{"type":"assistant","message":{"id":"msg_…","content":[{"type":"tool_use","id":"toolu_…","name":"Read","input":{"file_path":"<cwd>/notes.txt"}}],"…":"…"},"session_id":"<session-id>","uuid":"<uuid>"}
```

**Tool result:** a `user` event with a `tool_result` block. `tool_use_result` holds the tool's structured result, and
`tool_result_meta` says how the call was allowed (`"source":"config"` for a rule or mode, `"user_temporary"` for a
host allow, `"user_reject"` for a host deny).

```json
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_…","content":"1\talpha beta gamma\n"}]},"session_id":"<session-id>","uuid":"<uuid>","tool_use_result":{"type":"text","file":{"…":"…"}},"tool_result_meta":[{"id":"toolu_…","permission_decision":{"decision":"accept","source":"config","reason_type":"mode"}}]}
```

**The `uuid` on `assistant` and `user` events is the `uuid` of the matching record in the session's `.jsonl`.** The
live stream and the log file can be de-duplicated by it.

**Every reply a process logs is on its stdout, under the same `message.id`.** Tested on 2026-12-22 against `2.1.354` on
Windows with `haiku`, in a throwaway session deleted afterwards: a turn with a Bash call and a background agent, the turn
Claude Code started when the agent reported back, and a turn interrupted while its text streamed. The log's main thread
had four replies, and the stream had named each one in a `message_start`, which comes before anything of the reply is
logged. So a reply in the log with an id the chat's processes never said came from another writer, a terminal say
(`ClaudeChat.leftBehind`, SA-478). An error reply Claude Code writes itself (`"model":"<synthetic>"`) was not tried, and
is not counted (`SessionInfo.lastReply`).

**End of turn, with cost and usage:** a `result` event, always the last line of a turn.

```json
{"type":"result","subtype":"success","is_error":false,"num_turns":2,"stop_reason":"end_turn","terminal_reason":"completed","result":"The second word is beta.","session_id":"<session-id>","duration_ms":2800,"total_cost_usd":0.0157,"usage":{"input_tokens":4,"output_tokens":222,"cache_read_input_tokens":40407,"cache_creation_input_tokens":7146,"…":"…"},"model_usage_since_last_result":{"claude-haiku-…":{"inputTokens":2,"outputTokens":17,"costUSD":0.00056,"…":"…"}},"modelUsage":{"…":"…"},"permission_denials":[],"queued_turn_count":0,"result_index":0}
```

Watch the cost fields:

- `total_cost_usd` and `modelUsage` are **running totals for the whole session**, carried over from earlier processes
  (the CLI keeps them in a `cost-state` record in the log). They are not this turn's cost.
- `model_usage_since_last_result` is **this turn's** cost and tokens, per model. Use this for a per-turn figure.
- `usage` is this turn's tokens summed over its API calls. `num_turns` counts API round trips, not user turns.

**Errors.** There is no separate error event. A failed turn still ends with a `result`, with `is_error: true`:

| What went wrong | `result` | Also on stdout / stderr | Exit |
|---|---|---|---|
| Turn interrupted | `subtype:"error_during_execution"`, `stop_reason:null` | a `user` text event `[Request interrupted by user]` | process stays up |
| API error (unknown model, here) | `subtype:"success"`, `is_error:true`, `terminal_reason:"api_error"`, `api_error_status:404` | a synthetic `assistant` message (`"model":"<synthetic>"`) with the error text; a line on stderr | 1, after stdin closes |
| Unknown `--resume` id | `subtype:"error_during_execution"`, `num_turns:0`, `errors:["No conversation found with session ID: …"]` | the same text on stderr | 1, immediately |

So read `is_error`, not `subtype`. Stderr carries human-readable diagnostics and should be logged, not parsed.

**An error `result` before any `init` is a refused start, not a turn's (SA-809).** The chat puts the message and those
queued behind it back in the box, with the reason, and lets the process go (`startRefused` in `src/claudeChat.ts`). For a
chat that is not a fork's it asks for more than `is_error` and no `init`: `num_turns` must be 0, no line of the message's
turn may have come, `terminal_reason` must not start with `aborted`, and an `origin`, if there is one, must be `human`. What is known about each cause:

| Cause | What comes | The chat |
|---|---|---|
| The session's log is gone | An error `result` with `num_turns: 0`, no `init` (measured, the table above) | Gives it back |
| An unknown model | An API error (measured, the table above). A failed API request comes after `init` (measured in a fork, [claude-fork.md](claude-fork.md) section 2) | The turn's own error |
| An unknown flag | A line on stderr and exit code 1, no `result` (measured for `--include-hook-events`) | Handled at the exit |
| Not signed in, a usage limit, a UserPromptSubmit hook that blocks the prompt | **Not measured** before an `init`. The hook runs before `init` | By the rule above: without an `init` and with `num_turns: 0` it would come back, else it is the turn's own |

Read in the 2.1.357 executable's texts, not run: a `startup_failure_reason` always means a refused start, but a resume that
says "Failed to resume session" has none. So the chat doesn't go by that field.

An interrupted turn's `result` also carries `terminal_reason: "aborted_streaming"` and an `errors` entry that is a
diagnostic (`"[ede_diagnostic] result_type=user …"`), not a message for the user (seen while building SA-25). The chat
treats a turn it asked to interrupt, or one whose `terminal_reason` starts with `aborted`, as stopped rather than
failed. After an error result, closing stdin makes the process exit with code 1.

Other events seen and safe to ignore for a chat view: `system`/`status` (`"status":"requesting"`),
`system`/`thinking_tokens`. Anything unknown should be skipped. `rate_limit_event` carries the plan's usage limits
(section 11).

## 3. Resuming keeps the session id and the file

`--resume <id>` (without `--fork-session`) keeps the same `session_id` on every event and **appends to the same
`~/.claude/projects/<project-dir>/<id>.jsonl`**. No new file appears. The project folder is derived from the process's
working directory, so the chat must spawn the CLI with `cwd` set to the session's original project folder.

The appended records are ordinary log records, parented on the previous leaf through `parentUuid`. The CLI also writes
record types the transcript does not need (`queue-operation`, `api-request`, `api-request-blob`, `data-flow-records`,
`tools-used`, `derived-from`, `session-owner`, `mode`, `atis-latch`, `last-prompt`, `cost-state`). The extension's
current parser reads the resulting file without errors and shows the turns, so SA-22's live transcript can keep
watching the same file it already reads.

`--fork-session` exists for the opposite case (a new id and file). With `--resume-session-at` it forks at an earlier
message; see [`claude-fork.md`](claude-fork.md).

### The notices a resume writes (SA-306)

A process that resumes a session whose log lists background subagents with no word of ending (seen with 2.1.337) says
at start-up that they "didn't finish". It does so even when the process that launched them is still alive and running
them, as after Chat here's "Chat Anyway" while a terminal has the session open. The terminal's copy runs on and later
writes its normal `completed` notice. On stdout the event is a `task_notification` with `status: "stopped"` and
`reason: "unfinished_at_resume"`. The log keeps no `reason`, only:

- a `queue-operation` `enqueue` whose `<task-notification>` has `<status>stopped</status>`, **no `<tool-use-id>`**, and
  a summary such as `Background agent "Sleep a while" didn't finish before the previous session ended`;
- the same text again as a user record with `origin: {"kind": "task-notification"}` (no `producer` or `runId`), just
  before the record of the first message.

With several such agents it is one notice with one `<task-id>` per agent. Its summary has each name with its id, and `<`,
`>` and `&` in a name as entities: `3 background agents didn't finish before the previous session ended: "Review the
diff" (<id>), "Check &lt;a&gt;" (<id>), "Draft the notes" (<id>).`

Checked again on 2026-12-31 with 2.1.358, against a stand-in for the API, with
[`scripts/check-unfinished-agents-notice.mjs`](../../scripts/check-unfinished-agents-notice.mjs) (SA-896):

- It comes after a kill, in mid-turn or not, after a normal end, and while the first process still runs. It comes once:
  the next resume writes none.
- **In a fork the status is `failed`**, with the same summary ([claude-fork.md](claude-fork.md), section 7). A plain
  resume gave `failed` once too, after a kill so soon that the agent had no log of its own yet. A fork's folder has none
  either, and every session that had one gave `stopped`.
- **Background shells get a notice of their own**, also next to the agents'. For one it is `Background shell command
  didn't finish before the previous session ended`, with no name and **with a `<tool-use-id>`**. For several it is one
  notice with **no `<tool-use-id>`**: a `<task-id>` for each, one more that is an internal marker
  (`__orphan_summary__:shell`), and `2 background shell command tasks didn't finish before the previous session ended.
  Task ids: …`.
- **An agent that the user stopped gets a notice too**, when Stop (an interrupt) ended the turn and the agent, the process
  then ended, and the session is resumed: `stopped`, no `<tool-use-id>`, and `Background agent "Review the diff" was
  stopped`. At the stop itself the log only got an `enqueue` with `killed` and a `<tool-use-id>`. Two cases get the
  "didn't finish" notice instead (seen in the review of PR #694, not in the script): the agent was stopped on its own and
  the process ended before another message, and a fork made after Stop.

So neither `stopped` nor a missing `<tool-use-id>` says that agents didn't finish. Only the summary does. The transcript
shows that notice, and the fork's, as a line across the conversation (`unfinishedNotice` in `src/sessionParser.ts`). Its
words aren't Claude Code's, which are wrong while the first process is open. It is read from the log only, so it shows
once, and it is no prompt. Other notices stay hidden. `trackTasks` (src/liveSessions.ts) marks each task it names `orphaned` rather than ending it, and `tasksOf` and
`unorphaned` count an orphaned task as running only while some process holding the session now (this window's chats
included) started before its launch. When none did, the notice was right, and the task is dropped as before. The
shapes are in `test/fixtures/claude-code/resume-unfinished-notice*.jsonl`, `resume-stopped-notice.jsonl` and
`fork-unfinished-notice.jsonl`.

### "Was resumed by the user" (SA-307)

The user can resume a background subagent from its transcript view in Claude Code (seen with 2.1.332), usually after
it handed back. The main log then gets a notice with **no `<status>`** and no `<tool-use-id>`:

```
<task-notification>
<task-id>…</task-id>
<summary>Agent "…" was resumed by the user</summary>
<note>The user resumed this agent from its transcript view; it is running again. …</note>
</task-notification>
```

It comes as a `queue-operation` `enqueue`, and later as an `attachment` `queued_command` carrying **the enqueue's
timestamp**. In the one real case that copy was written after the agent's next notice ("is waiting on", delivered as a
user record), so read in file order the copy comes late. The run's own log gets the user's words as a `user` record with
`isMeta` and `origin: {"kind": "human"}` ("The user sent a new message while you were working: …"), then a new turn.

How it is read:

- `trackTasks` ends a task on no notice without a `<status>`. A "was resumed" one lists the agent again, whether it had
  ended or was still listed (waiting, or `orphaned`), from the notice's time: the row's time counts this run, and
  `tasksOf` checks it against the processes up at the resume. A task the log never launched is not listed.
- A resume notice not later than the task's last notice or end is a late copy and changes nothing.
- Any other notice for a resumed task that is logged no later than the resume (a waiting agent's "is waiting on" user
  record or `queued_command`, delivered after the resume) was written before it and changes nothing either.
- An agent listed again after a **hand-back** ends on its next notice, "is waiting on" included: its report was
  delivered, and before the resume that same notice did not list it. Otherwise it would show as waiting on its own
  background work for as long as the process lived. The mark lasts through that end, so a second resume of the same
  agent is read the same way.
- `ProgressTracker` (src/subagentProgress.ts) takes a `human` or `coordinator` meta record as a new turn, so a run that
  had handed back or ended reads as working until that turn ends.

The shapes are in `test/fixtures/claude-code/subagent-resumed-by-user*.jsonl` and `subagent-resumed-while-waiting.jsonl`.

### Resumed by the main session's SendMessage (SA-581)

Read on 2026-12-23 from this machine's own logs of 2.1.331 to 2.1.357: 64 resumes and 22 queued messages. The main
session's model can resume an agent that has ended by sending it a message. No "was resumed" notice is written. The only
word of it in the main log is the call's result, a `user` record whose `toolUseResult` is one of these:

```json
{"success":true,"message":"Resuming agent <short id>","resumedAgentId":"<agent-id>","revivedAgentId":"<agent-id>","pin":{"id":"<agent-id>","name":"…","ref":"…"}}
{"success":true,"message":"Message queued for delivery to <agent-id> at its next tool round. If it finishes first, it is resumed with the message and notifies again, …","queuedForAgent":true,"pin":{"…":"…"}}
{"success":false,"message":"Agent \"…\" could not be resumed: …"}
```

The second is for an agent still running, and 2.1.332 wrote it without `queuedForAgent`. A refused call has a string there
and `is_error` on the result.

- **The resumed run's end notice has the SendMessage call's id** as its `<tool-use-id>`, not the launch's.
- **The last run's own notice can come after the resume, with a later time.** An agent resumed between its hand-back and
  that notice had it logged 1 s after the resume. Only its `<tool-use-id>`, the last run's, tells it apart. The file is
  not in time order either: a call's result can come just after a `queue-operation` with a later time (15 and 55 ms, in
  2 of 407 SendMessage results), so that notice could also be written before the result.
- **An agent that ran in the foreground** can be resumed too, and then runs in the background.
- **An agent that finishes before a queued message reaches it** is resumed with it, and **the main log says nothing**. In
  the one case found, the hand-back and the end notice were logged 4 s after the message was queued, and 0.3 s later
  the agent's own log got the message as a `user` record with `isMeta` and `origin: {"kind": "coordinator"}`. That run's
  end notice has no `<tool-use-id>`. A second message to it was answered with "queued", so it was running.

How `trackTasks` reads it: a "Resuming" result lists the agent again from the result's time, whether it had ended, was
still listed, or ran in the foreground, unless a notice with that call's own id came first: then the resumed run has
ended already. A notice with the id of an earlier run is ignored, and so is a hand-back queued before the resume,
whenever it is delivered. A "queued" result changes nothing for a listed agent; for one the log has
the end of, it lists it again. Until such a second message, a run started by a queued message is not listed (SA-583).

The shapes are in `test/fixtures/claude-code/subagent-resumed-by-session.jsonl`, `subagent-message-queued.jsonl` and
`subagent-foreground-resumed.jsonl`.

## 4. Interrupting a turn

| Method | What happened | Process afterwards | Log afterwards |
|---|---|---|---|
| **Control request** on stdin | Stopped within ~30 ms | **Stays up and takes the next turn** | Partial `assistant` text, then a user record `[Request interrupted by user]`, the same as Esc in the terminal |
| `child.kill('SIGINT')` (Windows) | Process killed outright: exit `signal=SIGINT`, no `result` | Gone | The user prompt and nothing after it. On the next resume the CLI adds a synthetic `"No response requested."` assistant record |
| Closing stdin | **Does not interrupt.** The running turn (and anything queued) finishes, then the process exits 0 | Exits after the turn | Normal |
| `child.kill()` | Same as SIGINT on Windows | Gone | Same as SIGINT |

The control request, and its reply:

```json
{"type":"control_request","request_id":"<any id you choose>","request":{"subtype":"interrupt"}}
```

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<the same id>","response":{"still_queued":[]}}}
```

Then the turn closes with the interrupted `result` from the table in section 2. The next user line starts a new turn
in the same process, and Claude knows the previous one was interrupted.

**The log has the whole reply before the process exits (SA-503).** Measured with 2.1.354 on Windows, one short text reply
per run. With stdin closed at the `result` (three runs) or at the first text (one), the reply's record was in the log 0.4
to 0.7 s before the exit, and the log's last write came 0.3 to 0.5 s before it. An interrupt followed by closing stdin
left the partial reply and the interrupted record there 0.5 s before the exit. A process killed mid-reply logged nothing
of the reply. So once an ended chat's process has exited, the tab reads the log at once and keeps the live reply on
screen until that read is drawn (`dropEnded` in `src/transcriptPanel.ts`). A live reply that read did not bring then goes.

**An interrupt read before the turn has begun doesn't stop it (SA-622, SA-670).** Claude Code answers it and begins the
turn anyway. Seen with `2.1.357`: a message was written 0.02 s after the start, an interrupt at 3.20 s was answered at
3.36 s, `init` came at 3.94 s all the same, and a second interrupt then stopped the turn 0.2 s later (the table in
[vault-integration.md](vault-integration.md)). A new process needs about 3 to 4 s to its first `init`, so this is a chat's
first message, or the first after a restart.

So a Stop that may have come too early stays due (`stopping` in `src/claudeChat.ts`), and every turn that begins while it
does gets one more interrupt after its `init`. The status line says "Stopping…" and the Stop button stays until the turn
has ended.

| Stop is pressed | What is stopped |
|---|---|
| The running turn has replayed the message | That turn, with one interrupt. Nothing stays due |
| The message was written, and no replay has come yet | Any running turn, and each one that begins until the message's own has ended. A turn of Claude Code's own ahead of it doesn't use up the stop |
| Between a `result` and the turn of a message sent with Send now | That message's turn. Otherwise Stop leaves a message sent with Send now alone, but for the two cases below |
| Claude Code refused a worker's settings, whenever its reply comes (SA-622) | Everything written so far, those sent with Send now too |

- What is typed after the Stop waits in the chat's queue, without Send now, and runs once the stopped turn has ended.
- **A message sent with Send now before the Stop is stopped with the other one in two cases.** It is then in the transcript as
  stopped, or back in the box:
  - The other message's turn was stopped with no replay, and this one's turn begins next. Nothing on stdout tells it from the
    turn that is to be stopped.
  - Claude Code runs both in one turn, as it does with lines that wait together (section 1).
- **A turn that ends with no replay may be a task notification's.** The chat then waits up to 10 s for another `init`, and
  stops that turn too. If none comes, the message goes back to the box unless the log has it. The three real turns that were
  stopped at their `init` or soon after all had a replay (section 1a), so this wait should be rare. A Stop
  pressed during the wait ends with it, and does not count for the next message's turn.
- **A command that Claude Code answers itself (`/context`) isn't waited for,** though it has no replay either. A `result`
  with `num_turns: 0` (section 18) and a text or a `local_command` ends the turn of a message that starts with `/`. The text was
  seen for `/rc` (section 10), not checked for `/context`: with neither, the chat waits as above, since an empty `result` can be a
  task notification's.
- **A turn whose `result` is read together with its `init` gets no interrupt:** it could stop the turn after it.
- **After End chat now nothing more can be written.** A turn that begins after stdin has closed can run until the process is
  killed, 3 s later. **End chat** keeps stdin open until the turn has ended, so there the stop still works.
- **A turn that begins more than 10 s after the last `result` is not stopped,** and its message is in the box as well.

`node scripts/check-chat-stop.mjs` runs random sequences of all this against a made-up Claude Code. With real turns, only
the case in the first paragraph was run, for refused settings and not for the Stop button.

On Windows, signals are not real signals: Node's `kill` calls `TerminateProcess`, so only the control request gives a
clean stop.

## 5. `--permission-prompts none`

Anything that would have prompted is denied at once, and the turn carries on. The stream gets a `system`
`permission_denied` event, then the tool result is an error the model sees:

```json
{"type":"system","subtype":"permission_denied","tool_name":"Write","tool_use_id":"toolu_…","decision_reason_type":"asyncAgent","decision_reason":"no approval surface in this session; permission request denied automatically","message":"Permission for this tool use was denied. It requires approval, and this session has no approval surface … do not retry it: this action, and anything else that requires approval, will be denied the same way for the rest of this session. …","session_id":"<session-id>"}
```

```json
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_…","is_error":true,"content":"Permission for this tool use was denied. It requires approval, and this session has no approval surface …"}]},"session_id":"<session-id>","…":"…"}
```

The `result` lists it in `permission_denials` (`tool_name`, `tool_use_id`, `tool_input`). The model reports the
denial in its reply and does not retry.

**This message poisons the session.** It tells the model that approvals "will be denied the same way for the rest of
this session", and it stays in the transcript. In the next process on the same session, asked for the same Write, the
model did not call the tool at all and answered that it had been denied earlier. It only tried again when the prompt
said plainly that approvals now work. A chat that switches between `none`
and `host` on one session will hit this.

## 6. `--permission-prompts host`: it works, with `--permission-prompt-tool stdio`

`--permission-prompts host` is the default, but **on its own it does not send anything to stdout**: with no
`--permission-prompt-tool` the tool is denied (`system`/`permission_denied` with the plain message "Claude requested
permissions to write to …, but you haven't granted it yet."). Add **`--permission-prompt-tool stdio`** and the CLI
asks on stdout and waits for the reply on stdin. No `initialize` handshake was needed.

The request:

```json
{"type":"control_request","request_id":"<request-id>","request":{"subtype":"can_use_tool","tool_name":"Bash","display_name":"Bash","input":{"command":"mkdir out","description":"Create directory out"},"description":"Create directory out","tool_use_id":"toolu_…","blocked_path":"…","permission_suggestions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"mkdir out *"}],"behavior":"allow","destination":"localSettings"},{"type":"addDirectories","directories":["…"],"destination":"session"},{"type":"setMode","mode":"acceptEdits","destination":"session"}]}}
```

Allow (the tool runs with `updatedInput`, which may be the input unchanged or an edited copy):

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<request-id>","response":{"behavior":"allow","updatedInput":{"command":"mkdir out","description":"Create directory out"}}}}
```

Deny (the tool result is an error whose text is exactly `message`, and the model carries on):

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<request-id>","response":{"behavior":"deny","message":"The user declined."}}}
```

Both were tested and worked: an allowed Write created the file and the result's `tool_result_meta` said
`"source":"user_temporary"`; a denied Write left no file, the model quoted the deny message back, and the `result`
listed one denial. A denial by the host emits no `system`/`permission_denied` event; the error tool result and
`permission_denials` are the record of it.

A deny whose `message` carries the user's own words reaches the model the same way (checked again for SA-118, Claude
Code 2.1.332, `--model haiku`, in a throwaway session deleted afterwards). With `message` set to "The user declined this
tool call and said: name the file greeting.txt instead", the stdout `user` event and the log both held a
`tool_result` with `is_error: true` and exactly that text as `content` (the log's `toolUseResult` is the same text
with `Error: ` in front). The model quoted it and retried the Write as `greeting.txt`. Deny with note on a card sends
this shape; plain Deny keeps its fixed message.

The process blocks on the request until it is answered, so the extension must answer every `can_use_tool` (or
interrupt the turn) or the chat hangs. `permission_suggestions` are the "always allow" options the terminal offers.
Replying with them is section 6a. Replying with an edited `updatedInput` is section 6b.

**So the permission-card task can go ahead.**

### A subagent's request (SA-892)

Tested on 2026-12-31 with Claude Code `2.1.358` on Windows, against a stand-in for the API, so with no model. The script is
[`scripts/check-chat-agent-cards.mjs`](../../scripts/check-chat-agent-cards.mjs), which runs the chat's own code. Not
checked: macOS and Linux, Remote Control, and agents started by a workflow or a team.

A subagent's request has an `agent_id`: its `task_id` in `task_started`. The main session's has none. A foreground
subagent's request has it too, and otherwise looks the same as a background one's.

```json
{"type":"control_request","request_id":"<request-id>","request":{"subtype":"can_use_tool","tool_name":"Write","display_name":"Write","input":{"file_path":"…","content":"…"},"description":"notes.txt","permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}],"tool_use_id":"toolu_…","agent_id":"<task_id>"}}
```

**It can outlive the turn.** What becomes of a waiting request:

| Case | What came |
|---|---|
| Background subagent or fork, answered after the main turn's `result` | The answer arrives and the agent goes on |
| The same, with another turn run in between, after a turn that failed, or after `/clear` | The same |
| `interrupt`, with a turn running or not | Withdrawn, and the agent is stopped |
| `stop_task` on the agent, or on the parent of the one that asks | Withdrawn, and the agent is stopped |
| The model stops the agent (TaskStop) | Withdrawn, and the agent is stopped |
| Foreground subagent, or the main session, interrupted | Withdrawn before the `result` |
| Stdin closes with the request open | Not withdrawn: the call fails with "Tool permission stream closed before response received". Later calls fail without asking |
| An answer sent after a withdrawal | Ignored |

- **Withdrawn** is `{"type":"control_cancel_request","request_id":"…"}`. The agent's own `task_notification` with
  `status: "stopped"` follows at once, also for the child of a stopped parent.
- **A parent's end says nothing about its child.** A background agent can end while a background agent it started still
  waits for an answer.
- **An agent's end doesn't always mean that nothing waits under its id.** An agent sent a message once it has ended runs
  again with the same `task_id` (section 3, "Resumed by the main session's SendMessage"). In real logs its earlier run's
  notice at times came after that, when the new run may already be asking. Here it always came first, so the script gives
  it to the chat a second time. `task_started` and `task_notification` both have a `run_id`, a new one for each run. The
  request has none. `tool_use_id` doesn't tell the runs apart: a run started by a queued message has the launch's.
- **Older versions.** 2.1.200 sends `agent_id` and the withdrawals too. 2.1.89 never asks for a background subagent: it
  refuses the call itself.

**What the chat does with this.**

- A `result` closes only the open cards with no `agent_id` (`LiveChat.result` in `src/claudeChat.ts`). A subagent's stays,
  a log read leaves it, and a message can be sent meanwhile. Before, every card closed there, and the agent hung.
- A subagent's card closes on the withdrawal. The `task_notification` of the run that asks, whatever its status, closes
  it too, in case no withdrawal comes. That run is the agent's last `task_started` when the request came. With neither, or
  with a `run_id` missing or another run's, it stays open: a stale card costs a click, and a card closed too early leaves
  an agent waiting for good.
- Cards are answered in order, so a subagent's that is left open holds up those after it.
- Before a restart of Claude Code (another permission mode, say) an open card is denied while stdin is still open.
  With Remote Control on, stdin stays open for up to a second more (section 10), and the denied agent did ask again in
  that time. Such a request is denied at once, with no card.
- A withdrawn card says "What asked for it was stopped first.", unless Remote Control is on (section 10).

## 6a. Allowing with `updatedPermissions`

Finding for SA-37, tested on 2026-11-27 against the same `2.1.332` with the same driver (`--permissions allow
--suggest <types> [--suggest-dest <destination>]`), each run in a fresh throwaway folder and session, `haiku`, and
`--setting-sources project` or `project,local`.

An allow reply can carry the request's `permission_suggestions`, as they came or with another `destination`:

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<request-id>","response":{"behavior":"allow","updatedInput":{"command":"git tag first-tag","description":"…"},"updatedPermissions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"git tag *"}],"behavior":"allow","destination":"session"}]}}}
```

**What each request offered:**

| Request | `permission_suggestions` |
|---|---|
| Bash `git tag first-tag` in the working folder | `addRules` `Bash(git tag *)`, `destination: "localSettings"` |
| Write a new file in the working folder | `setMode` `acceptEdits`, `destination: "session"` |
| Write a new file in another folder | `setMode` `acceptEdits` and `addDirectories` (that folder), both `"session"` |
| Read a file in another folder | `addRules` `Read(//c/<that folder>/**)`, `"session"` (no `addDirectories`); the request also had `decision_reason_type: "workingDir"` |
| `ExitPlanMode` | none: no `permission_suggestions` key at all, but a `requires_user_interaction` key |

**What each did:**

| Sent | Later request of the same kind, same process | Settings files |
|---|---|---|
| `setMode acceptEdits`, `session` | Not asked: the next turn's `system`/`init` said `permissionMode: "acceptEdits"`, and the Write ran with `tool_result_meta` `source: "config"`, `reason_type: "mode"` | none |
| `addRules`, `localSettings` (as offered) | With `--setting-sources project,local`: not asked (`source: "config"`, `reason_type: "subcommandResults"`). With `--setting-sources project`: **asked again**, since local settings are not read | **Wrote `<cwd>/.claude/settings.local.json`** (folder and file created) with `{"permissions":{"allow":["Bash(git tag *)"]}}`, either way |
| `addRules` with `destination` changed to `session` | Not asked (`source: "config"`) | none |
| `addDirectories`, `session` | The next Write in that folder no longer offered `addDirectories` (only `setMode`), so the folder now counts as a working folder; the Write still asked, as one in the working folder does in `default` mode | none |

So all three types are honoured, `destination: "session"` works for every one of them (including the `addRules` that
was offered as `localSettings`), and only `localSettings` writes a file: the project's own
`.claude/settings.local.json`, which outlives the chat and every other Claude Code run in that folder.

**"Session" means this process.** A new process resuming the same session (`--resume`) asked again for the rule
granted with `session` before, and one started with `--permission-mode default` after a `setMode acceptEdits` reported
`default` and asked again for a Write. Nothing about these grants goes into the session's log.

**Approving a plan leaves plan mode for `default`.** With `--permission-mode plan`, the `ExitPlanMode` request was
allowed with its input unchanged (no `updatedPermissions`). The model then started on the plan in the same turn, and
its Write asked as it would in `default` (offering `setMode acceptEdits`). The next turn's `init` said
`permissionMode: "default"`. So once a plan is approved, the process is no longer in plan mode, and a picker that
still says Plan is wrong. An allow with a `setMode` grant leaves plan mode for that mode instead (SA-186, below).

**What the chat does with this (SA-37):** a card whose request offers suggestions has a third button, **Allow for
this session**. It sends every `addRules` (allow), `addDirectories` and `setMode` suggestion with `destination`
rewritten to `"session"`, so nothing is ever written to a settings file, and the card says what it grants. Unknown
types (and `setMode` to a mode the picker does not know) are left out. The grants last as long as the chat's process:
until the tab closes, End chat, or a change of permission mode restarts it. The picker follows the CLI's mode: at
once when a `setMode` grant or a plan approval is sent, and from every `init` after that.

**Which mode the next process starts in (SA-829):** the newest one, whatever changed it: a pick, Claude entering Plan by
itself, a plan approved into a mode, or a turn in a terminal. It is always the one the picker shows.
- A pick no process has run in yet is kept, but only by its tab: closing the tab drops it. One that has been used gives
  way to a newer change. From then on the session's mode is always passed, also when the settings files give the same.
- A grant's `setMode` is the exception. When its process exits by itself, the picker goes back to the mode before the
  grant. After End chat the log's last mode counts (SA-312), the grant's included, unless a picked mode has been used in
  the session: then the mode before the grant stands there too.
- With no mode picked or recorded, no `--permission-mode` is passed. If the settings files give another mode by the
  next start than the picker shows, the stricter of the two is passed, and the picker shows it before the process
  starts. One the picker has no entry for counts as Ask me.
- The log's mode records have no time, so the chat counts them (`SessionInfo.modeNotes`): more of them than when the
  chat's process ended means a newer change. For one of only the mode, made elsewhere while that process still ran, the
  order can't be told, and the stricter mode is used (Plan, Ask me, Accept edits, Auto; `dontAsk` counts as Ask me). A
  fork made while it still runs goes by the same rule. A turn has a time, so one after the chat's last turn and pick is
  newer.
- `test/activationModeOrders.test.js` has this rule written out, and checks it over random orders of these changes.

### Approving a plan into a mode (SA-186)

Tested on 2026-12-01 against Claude Code `2.1.333`, `--model haiku`, `--setting-sources project`,
`--no-session-persistence`, `--permission-mode plan --permission-prompt-tool stdio`, in throwaway folders deleted
afterwards. The driver's `--plan-mode <mode>` answers the `ExitPlanMode` request with a `setMode` grant that the request
never offered. Two turns each: "make a short plan to create hello.txt, then carry it out", then a second task.

**The request offers nothing to choose from.** As in SA-37, the `ExitPlanMode` request has no `permission_suggestions`:
its keys were `subtype`, `tool_name`, `display_name`, `input` (`plan` and `planFilePath`), `tool_use_id` and
`requires_user_interaction: true`. The terminal's choices (auto, accept edits, approve each edit) are the terminal's own.

**A `setMode` grant with the allow switches the mode in the same process.** The reply:

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<request-id>","response":{"behavior":"allow","updatedInput":{"plan":"…","planFilePath":"…"},"updatedPermissions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]}}}
```

| Grant sent | Right after the reply | Rest of the turn | Next turn, same process |
|---|---|---|---|
| `setMode` `acceptEdits` | `system`/`status` with `"permissionMode":"acceptEdits"`, before the tool result | The Write and Read of the plan ran unasked: `tool_result_meta` `source: "config"`, `reason_type: "mode"` | `init` said `permissionMode: "acceptEdits"`; a Write of another file ran unasked |
| `setMode` `auto` | `system`/`status` with `"permissionMode":"auto"` | The same, unasked | `init` said `permissionMode: "auto"`; a Bash `mkdir` ran unasked |
| none (SA-37) | | Asked as in `default` | `init` said `permissionMode: "default"` |

The tool result Claude got was "User has approved your plan. You can now start coding. …" each time: the grant does
not change what Claude is told. The `status` event looks like `{"type":"system","subtype":"status","status":null,
"permissionMode":"auto","uuid":"…","session_id":"…"}`; the other `status` events of a turn (`"status":"requesting"`)
carry no `permissionMode`. The `initialize` reply has `current_permission_mode` but nothing that says whether `auto` is
offered.

Not tested: a CLI or account without `auto` answering a `setMode` `auto` grant. The `status` event, then the next
`init`, are what would show the mode it really runs in.

**What the chat does with this (SA-186):** a plan card offers **Approve and use Auto**, **Approve and accept edits** and
**Approve and ask me**, next to Keep planning. Auto and Accept edits send their `setMode` grant with
`destination: "session"`; Ask me sends the plain allow, as before. The main button is the mode the picker showed when
Plan was picked (kept per tab), else Ask me. Auto is left out once Claude Code has refused it in that chat: a process
started with `--permission-mode auto` whose `init` reported another mode, or a plan approved into Auto after which the
process reported another. The picker follows the approved mode at once, then every `status` event's `permissionMode`
and every `init`; a report other than the approved mode adds a notice. The next process starts in the approved mode too
(SA-829, above). The answered card says "Plan approved: Claude goes on in <mode>".

### How a plan is logged (SA-228)

Read from real session logs on 2026-12-03 (nine ExitPlanMode calls in five sessions; synthetic copies of the record
shapes in `test/fixtures/claude-code/exit-plan-mode.jsonl`).

- **The call** has `input: {plan, planFilePath}`. One older call had `input: {}`, with no plan at all.
- **Approved:** a plain `tool_result` whose text opens "User has approved your plan. You can now start coding.", and
  the record's `toolUseResult` is `{plan, isAgent, filePath}`. Newer builds add `permissionDecision: {decision:
  "accept", source: "user_temporary"}`. A `plan_mode_exit` attachment follows.
- **Rejected at the terminal:** an error result, "The user doesn't want to proceed with this tool use. … To tell you
  how to proceed, the user said:\n<note>", with `toolDenialKind: "user-rejected"`, `userFeedback` (the note) and, in
  newer builds, `permissionDecision: {decision: "reject", source: "user_reject"}`, as for any rejected call (SA-229).
  Chat here's Keep planning leaves its own deny message (`PLAN_DENY_MESSAGE`, or `PLAN_DENY_NOTE_PREFIX` and the note).
- **The mode it was approved into** is not on the result. Claude Code appends session-state records from time to
  time (`last-prompt`, `mode`, `permission-mode`, …), and in every approved case the first `{"type":"permission-mode",
  "permissionMode":…}` after the result named the mode the session went on in (`auto` in all of them). The transcript
  uses that record only when it comes before the next prompt, since by then the user may have picked another mode.
  The approval record itself has no `permissionMode`, so the mode on a logged plan card is the next `permission-mode`
  snapshot's: a mode change made inside the same turn (Shift+Tab or the picker) before that record is written would
  be named instead.

### Saving a rule to the project's local settings (SA-62)

Tested on 2026-11-29 against the same `2.1.332`, `haiku`, in a fresh throwaway folder holding an empty git repository,
with **the chat's own flags**: `--replay-user-messages --permission-prompt-tool stdio --permission-mode default` and
**no `--setting-sources`**. That is what `chatArgs` passes, so Claude Code reads all its sources: user, project and
local settings. (The SA-37 runs above used `--setting-sources project`, which is why a `localSettings` rule was asked
again there.)

| Step | What happened |
|---|---|
| `git tag first-tag`, answered with the `addRules` suggestion **sent back unchanged** (`destination: "localSettings"`) | Ran (`source: "user_temporary"`). Claude Code created `<cwd>/.claude/settings.local.json` with `{"permissions":{"allow":["Bash(git tag *)"]}}` |
| `git tag second-tag`, next turn, same process | Not asked: `source: "config"`, `reason_type: "subcommandResults"` |
| `git tag third-tag`, a **new process** (`--resume` of the same session, same flags) whose host would deny everything | Not asked, ran (`source: "config"`, `reason_type: "subcommandResults"`) |
| `claude -p --permission-mode default` from a terminal in that folder, a new session, no prompt tool: `git tag fourth-tag`, then `git branch extra-branch` | The tag ran; the branch, which no rule covers, was refused ("requires approval") and listed in `permission_denials` |

After the `addRules` reply Claude Code also wrote the reply back on stdout as a `control_response` with the request's
id (with `--replay-user-messages`). It names no request of the chat's own, so the chat ignores it.

**So a saved rule holds in the chat that saved it, in every later chat from the extension, and in the terminal CLI.**
`localSettings` is the destination Claude Code itself offers for a Bash rule, and the only one the extension passes
on: `projectSettings` (`.claude/settings.json`, usually committed and shared) and `userSettings` (every project) are
never sent, and `addDirectories` and `setMode` are only ever granted for the session.

**Git.** In the test folder `git status` stayed clean after the file appeared: `git check-ignore` matched
`**/.claude/settings.local.json` in the user's global ignore file (`~/.config/git/ignore`), which held only that
line and was dated the day of the SA-37 runs, the first time a `localSettings` rule was written on this machine. That
points to Claude Code adding the entry itself, but it was not proven (the check would have needed git pointed at
another global config). Where nothing ignores the file (another machine's global ignore, a project `.gitignore` that
un-ignores `.claude/`), it shows up in `git status` as untracked and a broad `git add` would commit it. The button's
tooltip and the README say so.

**What the chat does with this (SA-62):** a card whose request offers an `addRules` allow suggestion with
`destination: "localSettings"` has a fourth button, **Always allow in settings.local.json**, and a line showing the
exact rule (`Always allow saves Bash(git tag *) to .claude/settings.local.json.`). The tooltip names the rule and the
file and says what happens when the file is not ignored. Clicking it sends only those suggestions, as Claude Code
offered them, and the card then says "Allowed and saved to .claude/settings.local.json: Bash(git tag *)". The
extension never writes the file: Claude Code does, as it does for the terminal's "don't ask again".

## 6b. Allowing with an edited `updatedInput`

Finding for SA-123, tested on 2026-11-30 against Claude Code `2.1.332`, `--model haiku`, `--setting-sources project`,
`--permission-prompt-tool stdio --permission-mode default`, in a throwaway folder and session (both deleted
afterwards). An Edit (`old_string` "helo world" asked to become "goodbye world") was allowed with `new_string` changed to
"farewell world", and a Write of a new file was allowed with `content` changed.

**The tool runs with the edited input.** The file got "farewell world", and the new file the edited content.

**Claude is told that the input was changed, not how.** The tool results, as the model gets them:

```json
{"type":"tool_result","tool_use_id":"toolu_…","content":"The file <path> has been updated successfully.  The user modified your proposed changes before accepting them. ."}
{"type":"tool_result","tool_use_id":"toolu_…","content":"File created successfully at: <path> The user modified your proposed content before accepting it."}
```

The `tool_use_result` (the log's `toolUseResult`) has `userModified: true` and what was applied: for the Edit,
`oldString`, `newString` (the edited one), `originalFile`, `structuredPatch` and `contentNotInModelContext: true`; for
the Write, `type: "create"` and `content` (the edited one). Asked afterwards, without tools, whether either change came
out differently from what it asked for, the model said both had been modified "though neither says how", and that it
would have to read the files to know.

**The log keeps the proposal.** The assistant record's `tool_use` input is still what Claude asked for ("goodbye
world"); only the tool result's `toolUseResult` has what was written.

**Trailing whitespace survives.** Claude Code's binary has a normaliser in `normalizeToolInput` that trims trailing
whitespace from each line of an Edit's `new_string` (all files but `.md`/`.mdx`). Tested again on 2026-11-30 against `2.1.333` (same
flags plus `--no-session-persistence`, throwaway folder deleted afterwards): three Edits, on a `.ts`, a `.txt` and a
`.md` file, were allowed with an `updatedInput` whose `new_string` ended one line with spaces the user had added
(`"const a = 11;  \n"`) and kept a line that already ended with spaces in the file. All three files were written with
every trailing space, and `toolUseResult.newString` had them too. So that trimming does not touch `updatedInput`.

**The text sent back has to be the text that came (SA-750).** Tested on 2026-12-30 against `2.1.357` and a made-up API
on this computer, with Writes of Japanese text, accents and emoji. Claude Code's stdout arrived in chunks of at most
65,536 bytes, cut where they fell: in 6 to 21 places inside a character for a Write of 100 KB or more. The chat turned
each chunk into text by itself then, so Allow sent `updatedInput` back with replacement characters, and Claude Code
wrote them: none in a 40 KB file, 0 and 3 in two of 100 KB, 7 and 8 in two of 300 KB. Nothing repaired them, and Claude
was told that the user had modified the content. With one decoder for each stream the files were exactly what was asked
for. So everything that reads a child's stdout or stderr goes through `onText` (`src/childOutput.ts`), and
`test/childOutput.test.js` refuses any other way. The one exception is the Copilot runtime's stdout, whose messages are
counted in bytes.

**What the chat does with this (SA-123):** an Edit, MultiEdit or Write card has **View diff**, a read-only diff of the
file against it with the change, and **Edit, then allow**, the same diff with the right side editable (a copy in the
extension's storage folder). **Allow with my edits** then allows the call with that text as `updatedInput`: `content`
for a Write; for an Edit, one edit whose `old_string` is the fewest whole lines of the file (as the diff showed it),
each with its `\n`, that cover every change and occur once in it. Whole lines read as code in Claude's tool row and
never split a character. A MultiEdit gets the same edit as its only entry in `edits`, since the reply goes to the tool
that asked. Text the same as the proposal sends the input unchanged. Text the same as the file now (an Edit or MultiEdit
edited back) would be an `old_string` equal to its `new_string`, which Edit rejects, so the card is denied instead with
"The user reviewed the change and kept the file as it is." (`KEPT_MESSAGE` in `src/denyMessages.ts`). It is one of the
chat's own deny messages, so the call reads as declined both in the live row and in the transcript (SA-238).

**What the transcript does with this (SA-157):** `parseTranscript` shows an Edit or Write whose result record's
`toolUseResult` has `userModified: true` with what ran: the call's input with `old_string`/`new_string` taken from
`oldString`/`newString` (Edit), or `content` from `content` (Write), and `userModified` set on the tool part. The row is
marked "edited by you", and the session's edits (`editsAsDiff`) carry the same text with a note. Anything else, a
missing field or a record holding more than one tool result (whose `toolUseResult` could belong to either) included,
leaves the call as proposed. A MultiEdit is left as proposed too: its result's shape when edited is not recorded here.

## 7. How `--permission-mode` combines with the above

Each mode was run on a fresh session with `--permission-prompt-tool stdio` and a host that denies everything, asking
for one Write of a new file and one Bash `mkdir` in the working folder. "prompt" means a `can_use_tool` request
reached the host.

| `--permission-mode` | `init` reports | Write a new file | Bash `mkdir` | Notes |
|---|---|---|---|---|
| (none) / `manual` | `default` | prompt | prompt | `manual` is reported as `default`; they behaved the same |
| `acceptEdits` | `acceptEdits` | allowed, no prompt | allowed, no prompt | File-system commands inside the working folder count as edits |
| `auto` | `auto` | allowed, no prompt | allowed, no prompt | The CLI's own classifier decides; nothing reached the host |
| `dontAsk` | `dontAsk` | denied, no prompt | denied, no prompt | `system`/`permission_denied` with `"decision_reason_type":"mode"`; the host never hears |
| `plan` | `plan` | — | — | The model only plans: read-only Bash (`echo`) ran, the plan went to a file under `~/.claude/plans/`, and the one prompt was `can_use_tool` for **`ExitPlanMode`**, with the plan text in `input.plan` |

Read-only commands (`echo`) ran without a prompt in every mode.

Put together: the mode decides first, and only what the mode leaves undecided becomes a prompt. `--permission-prompts`
then decides where that prompt goes: to the host (`host` plus `--permission-prompt-tool stdio`) or straight to a
denial (`none`). `dontAsk` behaves much like `none` but says "don't ask mode" to the model instead of "no approval
surface". A plan-mode chat needs a card for `ExitPlanMode` (approve the plan or not), which is a different card from a
tool permission.

Without `--setting-sources project` the user's own `defaultMode` applies (on the test machine, `auto`), so the
extension should pass `--permission-mode` explicitly rather than inherit it.

**Leaving it to the settings (SA-86).** The chat now does inherit it by default: `claudeSessions.chatPermissionMode`
is `claudeCode` unless set otherwise, and then no `--permission-mode` is passed until the user picks a mode. Checked on
2026-12-01 against `2.1.333`, a `--resume`d `-p` process with no `--permission-mode`, `--model` or `--effort`, in a
throwaway folder (deleted afterwards):

- A project `.claude/settings.json` with `permissions.defaultMode` `acceptEdits`, `model` `haiku` and `effortLevel`
  `low` gave an `init` with `"permissionMode":"acceptEdits"` and `"model":"claude-haiku-5-5"`, and log records with
  `"effort":"low"`. The session's last model (`sonnet`, from an earlier `--model sonnet` process) did **not** carry
  over: the settings' model wins on resume (section 16 saw the last model only under `--setting-sources project`).
- Adding `.claude/settings.local.json` with `defaultMode` `plan` gave `plan`: the local file wins over the project one.
- `ANTHROPIC_MODEL=sonnet` and `CLAUDE_CODE_EFFORT_LEVEL=high` won over the files' `haiku` and `low`.

The extension reads the same files read-only (`src/claudeSettings.ts`: managed `managed-settings.json` and its
`managed-settings.d/`, the project's `settings.local.json` and `settings.json`, then `settings.json` under
`CLAUDE_CONFIG_DIR` or `~/.claude`) only to fill the pickers before the first `init`; the first `init` then wins.

### Where managed settings come from (SA-192)

Checked on 2026-12-09 against Claude Code's "Deploy managed settings" documentation
(code.claude.com/docs/en/managed-settings) and the strings in the `2.1.340` `claude.exe` and its bundled settings
schema (`managedSourcesBehavior`, `policyHelper`, `parentSettingsBehavior`, `wslInheritsWindowsSettings`,
`HKLM\SOFTWARE\Policies\ClaudeCode`, `/Library/Managed Preferences/com.anthropic.claudecode.plist`). Nothing on the
test machine was written: no registry key, policy file or Program Files folder, and none existed there.

The managed sources, highest first:

| Rank | Source | Where |
|---|---|---|
| 1 | Server-managed settings | Fetched from claude.ai or a Claude apps gateway, cached locally; only with an eligible login |
| 2 | MDM / OS policy | macOS: the `com.anthropic.claudecode` managed-preferences plist. Windows: a `Settings` value (`REG_SZ` or `REG_EXPAND_SZ`, holding JSON) under `HKLM\SOFTWARE\Policies\ClaudeCode` |
| 3 | Managed files | `managed-settings.json`, then `managed-settings.d/*.json`, in `C:\Program Files\ClaudeCode`, `/Library/Application Support/ClaudeCode` or `/etc/claude-code` |
| 4 | Per-user policy (Windows) | `Settings` under `HKCU\SOFTWARE\Policies\ClaudeCode`, used only when no admin source above it is present |

Besides these: a `policyHelper` executable named by the chosen source, whose output replaces the managed tier; an
embedding host's parent tier (`--managed-settings <json>`, restrictive keys only, dropped when an admin source is
present); and on WSL, the Windows chain when `wslInheritsWindowsSettings` is set.

How they combine. By default (`managedSourcesBehavior: "first-wins"`) the highest source with at least one policy key
*is* the managed tier, and the others are not read for it. `"merge"` is an opt-in. Inside the file tier, per the
documentation, `managed-settings.json` is read first, then the `*.json` files in `managed-settings.d/` in alphabetical
order; hidden files (a name starting with `.`) and files not ending in `.json` are skipped; a later file's scalar value
replaces an earlier one's.

**Not verified against a CLI run:** the drop-in order and the hidden-file rule come from the documentation only. Testing
them needs a write to `C:\Program Files\ClaudeCode` (admin rights), and `CLAUDE_CODE_MANAGED_SETTINGS_PATH`, which the
binary names, had no effect when pointed at a throwaway folder or file. Whether "alphabetical" is code-unit order (what
the extension's `.sort()` does) or a locale order is open; it matters only for mixed-case or non-ASCII names.

**Claude Code reports the tier it composed.** The `get_settings` reply (16b) lists a `{"source":"policySettings",
"settings":{…}}` entry in `sources` when managed settings apply, and none when they do not. Checked with the parent tier
only: `--managed-settings '{"permissions":{"deny":["Bash(rm:*)"]},"model":"haiku"}'` in a throwaway `CLAUDE_CONFIG_DIR`
gave a `policySettings` entry with the `permissions` block, and without `model`, which that tier drops as not
restrictive. It is reported under the probe's own `--setting-sources user`: policy is read whatever
`--setting-sources` says. `CLAUDE_CODE_REMOTE_SETTINGS_PATH` and `CLAUDE_CODE_MOCK_REMOTE_SETTINGS` changed nothing with
no login (`served_settings_state: "ineligible"`).

**An admin source's effort is reported too (SA-412).** On `2.1.354`, with a real `managed-settings.json` in the
system's folder on a hosted Windows and a hosted Linux runner, `policySettings` listed its `effortLevel`,
`maxEffortLevel` and per-model `modelSettings` effort (16a has the run).

**Not verified:** that an admin source's `model` and `permissions.defaultMode` appear in `policySettings`, and anything
about a registry, plist or server source. The parent tier filters the first two out, and the SA-412 run did not set them.

**What the extension does** (`managedFromSettings` in `src/defaultsProbe.ts`, `claudeDefaults` in
`src/claudeSettings.ts`):

1. It reads no registry key, plist or server cache itself, and runs no policy helper: copying the ranking, the merge
   option and the helper would drift with Claude Code. It takes `policySettings` from the defaults probe that runs with
   no `--model` (16b), which every Claude Code tab now asks once per window and again every 30 minutes, or at once when
   the managed file or a drop-in is added, removed or edited.
2. With an answer, that object is the one managed layer, in place of the files; mode, model, effort, per-model levels
   and `maxEffortLevel` caps all come from it. An answer with `sources` and no `policySettings` means no managed layer:
   the managed files are not read then either (a higher source won, or none applies).
3. With no answer yet, a CLI whose reply has no `sources` list, a `policySettings` entry that is not an object, or an
   answer older than the last change to the managed files, it reads the managed file and its drop-ins as before, in
   code-unit name order, skipping hidden ones. Before Claude Code answers, the pickers can then be wrong on a machine
   whose managed settings come from the server, the registry, a plist or a policy helper, or where first-wins passes
   over the files.

## 8. Windows: `.cmd` shims and a session open twice

**Spawn `claude.exe` directly.** The native installer puts `claude.exe` on the PATH (`~/.local/bin`), and spawning it
with no shell works; `spawn('claude', …)` finds it on the PATH by itself, because Node's PATH search on Windows tries
`.exe` (but never `.cmd`). An npm-style `claude.cmd` shim cannot be spawned without a shell: Node 24 throws `EINVAL`
synchronously from `spawn()` (the CVE-2024-27980 fix), so wrap the call in `try`. Running the shim through
`cmd.exe /d /s /c` (what `shell: true` does) works, but has two real problems:

- **cmd rewrites the arguments.** An `--append-system-prompt` containing `50%OS%50` reached Claude as
  `50Windows_NT50`. Quoting kept `&` safe, but `%VAR%` is expanded inside quotes. User text sent over stdin is not
  affected; any user text put on the command line is.
- **Killing it orphans Claude.** `child.kill()` killed `cmd.exe` and the `exit` event fired, but `claude.exe` kept
  running and finished the turn, still writing to the pipe and the log. Only a control-request interrupt (or killing
  the process tree) stops it.

That is Chat here. The terminals (SA-532, `src/terminalCommand.ts`) start what npm's own shim names, and give any other
script only text cmd cannot act on: a line break cannot be quoted for cmd at all, and a plain `&` was enough to end a
worker's message, since the `\"` before it closes cmd's quotes.

So: resolve `claude.exe` (the configured path, then PATH lookup for `claude.exe`), spawn it without a shell, keep
user text on stdin, and if only a `.cmd` can be found, either resolve the `.exe` or `node … cli.js` it points at, or
refuse with a clear message.

**Start in `C:\…`, never `c:\…`.** VS Code's `uri.fsPath` gives a Windows drive letter in lower case, and a terminal
starts Claude Code from `C:\…`. Claude Code compares folder paths case-sensitively in two places, so a process started
in `c:\…` behaves as if it were in another folder:

- **Project settings.** `~/.claude.json` keys a project's MCP servers, trust and allowed tools by the folder path. A
  chat started in `c:\…` looked up a different, empty entry and lost the project's MCP servers (SA-132).
- **Agent worktrees.** The Agent tool with `isolation: worktree` creates a worktree under `.claude/worktrees/` and then
  checks that git puts its working tree where Claude Code expects. Git reports `C:/…`. A session whose `cwd` is
  `c:\…` therefore fails that check every time ("Refusing to use c:\…\.claude\worktrees\agent-… as an isolation
  worktree: git resolves its working tree to C:/…/.claude/worktrees/agent-…"). It can start no isolated subagent, and
  each try leaves an empty, locked worktree behind (SA-173).

So every launch goes through `launchFolder` (`src/launchFolder.ts`), which upper-cases the drive letter on Windows: the
spawners in `transcriptPanel.ts` (`spawnChat` for the chat and keep-warm pings; `spawnCheck` for Check now and the
chips' and `/` menu's probes; `spawnCopilot` for Copilot CLI turns), `claudeTerminalOptions` in `extension.ts` for every terminal, and the copied resume command,
whose `cd "…"` cmd.exe would otherwise keep as typed. VS Code also upper-cases a terminal's drive letter itself, but
the extension does not rely on that. `activationTerminal.test.js` starts each of these from a `c:\…` folder and checks that
the process or terminal starts in `C:\…`.

**The same session open twice.** Two stream-json processes resumed the same session at once (one mid-turn, the other
asking a short question). Neither was refused, both kept the same session id, and **both appended to the same
`.jsonl`**. The second process read the first one's half-written turn, closed it with a synthetic
`"No response requested."` assistant record, and continued from there; the first process then wrote its answer
parented on the record before that. The file now holds two branches of the conversation interleaved, and the
extension's parser, reading it in file order, merged the two answers into one assistant entry.

An interactive terminal session was not driven in this trial, because it needs a real TTY. It writes the same log
through the same code path, so expect the same behaviour: no lock, no warning, interleaved branches. The CLI's
`--bg --resume` help text mentions starting a copy "when the session is already running", so some detection exists for
background sessions, but plain `-p --resume` did not use it.

## 9. Recommendation for the chat task (SA-25)

1. **One long-lived process per open chat**, spawned on the first message, kept for the life of the transcript view,
   with stdin closed when the view closes. Spawn `claude.exe` with `shell: false`, `cwd` set to the session's project
   folder, and:
   `-p --resume <id> --input-format stream-json --output-format stream-json --include-partial-messages --verbose
   --permission-prompt-tool stdio --permission-mode <explicit>`.
   The chat process alone also gets `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` added to the inherited environment
   (`FILE_CHECKPOINT_ENV` and `chatEnv` in `claudeChat.ts`), so its edits can be rewound later
   ([rewind-and-checkpoints.md](rewind-and-checkpoints.md)). A value the user already set for that variable is kept,
   even `0`, and `CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING` passes through, which Claude Code lets win. One-shot runs
   (keep-warm) and the usage, commands and defaults probes edit nothing and inherit the environment unchanged.
2. **Render live from stdout, keep the file as the record.** Stream `text_delta`s into a pending bubble, replace it
   with the `assistant` blocks as they land (grouped by `message.id`), and end the turn on `result`. Skip unknown
   event types. When the file watcher re-reads the `.jsonl`, de-duplicate by `uuid`.
3. **Cost per turn from `model_usage_since_last_result`**, not `total_cost_usd`.
4. **Stop button = control request `interrupt`.** Never kill the process for a stop; keep `kill()` for disposal only.
5. **Permission cards** answer `can_use_tool` with allow/deny, and a separate card for `ExitPlanMode`. Every request
   must be answered or the turn hangs, so closing the view while a card is open should deny it or interrupt.
   Use `--permission-prompts none` only for a "never ask" setting, and warn that it poisons the session (section 5).
6. **Let the user type during a turn**; the CLI queues it. Show the bubble optimistically.
7. **Guard against a second writer.** Before spawning, warn when the session's file was written in the last
   few seconds or a terminal for it is open, since two writers fork the log (section 8).
8. **Errors come in `result`.** Show `result.result` or `errors[]` when `is_error` is true, and log stderr.

## 10. Remote Control from a stream-json process

Finding for SA-76, tested on 2026-11-28 against the same `2.1.332`. Every run used a fresh throwaway folder, `haiku`,
`--setting-sources project` and `--permission-prompt-tool stdio`, through a small driver that redacted every URL and id
before printing, so no link was ever shown or opened. Remote Control was turned off at the end of every run, and the
last run on the one resumed throwaway session left its `bridge-session` record cleared. No real session was used.

**Short answer: yes.** The `/rc` slash command is refused in `-p` mode, but a `remote_control` control request on
stdin turns Remote Control on and off for the running process, on a new or a `--resume`d session, before the first turn
or between turns.

### What does not work

| Tried | Result |
|---|---|
| `/remote-control` (or `/rc`) sent as a user turn | Refused locally, no API call. A synthetic `assistant` message `"/remote-control isn't available in this environment."` with `"local_command_outcome":{"kind":"unavailable_headless"}`, then a `result` with that text and `num_turns: 0`. The log gets two `system`/`local_command` records |
| `--remote-control` on the command line with `-p` | Ignored silently. The help says it starts an *interactive* session; no `bridge_state` event appeared |
| `--settings '{"remoteControlAtStartup":true}'` with `-p` | Ignored silently, as above |
| `system`/`init` `slash_commands` | Lists no `remote-control` command in `-p` mode |

### The control request

```json
{"type":"control_request","request_id":"rc-1","request":{"subtype":"remote_control","enabled":true}}
```

The CLI's own SDK client sends the same request, with optional `name`, `reattach_session_id`, `keep_session_on_exit`
and `work_secret` fields (read from the CLI's bundled code; only `enabled` was tested). The stream, in order:

```json
{"type":"system","subtype":"bridge_state","state":"ready","uuid":"<uuid>","session_id":"<session-id>"}
{"type":"system","subtype":"background_tasks_changed","tasks":[],"uuid":"<uuid>","session_id":"<session-id>"}
{"type":"control_response","response":{"subtype":"success","request_id":"rc-1","response":{"session_url":"<redacted-url>","connect_url":"<redacted-url>","environment_id":"","bridge_epoch":1,"bridge_session_id":"cse_<id>"}}}
{"type":"system","subtype":"bridge_state","state":"connected","bridge_epoch":1,"uuid":"<uuid>","session_id":"<session-id>"}
```

So the process prints **two links, in the control response** (not as text): `session_url`, the claude.ai page for this
session, and `connect_url`. There is no pairing code. The reply came within about a second. `bridge_state` `connected`
can arrive after the `control_response`, and in one run it arrived after the next request had already been sent.

Turning it off:

```json
{"type":"control_request","request_id":"rc-2","request":{"subtype":"remote_control","enabled":false}}
```

```json
{"type":"control_response","response":{"subtype":"success","request_id":"rc-2"}}
```

No `bridge_state` event follows the off reply. Sending `enabled: false` when it is already off also answers `success`.

While it was on, a turn's stream also carried a `system`/`post_turn_summary` event (`status_category`, `status_detail`,
`needs_action`), which did not appear in turns without Remote Control. It is safe to skip.

### What it leaves in the session log

Enabling appends a record the transcript does not need, and disabling appends the same record with an empty id:

```json
{"type":"bridge-session","sessionId":"<session-id>","bridgeSessionId":"cse_<id>","lastSequenceNum":0,"ownerAccountUuid":"<uuid>","ownerOrganizationUuid":"<uuid>"}
{"type":"bridge-session","sessionId":"<session-id>","bridgeSessionId":"","lastSequenceNum":0}
```

A `data-flow-records` record also listed `RemoteControlLinked` and `RemoteControlInput` entries. The extension's parser
read the resulting file without errors and showed the same turns as before. The `bridge-session` record has no `uuid`
or `message`, so it is skipped like the other bookkeeping records in section 3.

### Process lifetime

- **Closing stdin with Remote Control on** let the process exit normally (code 0, under a second after the turn), but
  **no clearing `bridge-session` record was written**, so the log still names the bridge session.
- **The next `--resume` does not reconnect by itself.** A turn in a new process showed no `bridge_state` event.
- **Turning it on again in that new process reused the same `bridge_session_id`**, so the same remote session (and,
  presumably, the same links) comes back. An `enabled: false` then wrote the clearing record.

So "on" belongs to the process, like the `session` permission grants in section 6a. A chat that wants Remote Control to
survive a restart (End chat, a permission-mode change, an exit) has to send the request again in the new process.

### What was not tested

These need the remote side, which means opening the link, and that was out of scope:

- **A message typed on claude.ai or the phone while the extension is also sending.** Both reach the same process: the
  bridge is inside the process the extension spawned, not a second CLI, so there is one writer and the log does not
  fork the way section 8's two processes did. The CLI's inbound filter accepts `user`, `control_request` and
  `control_cancel_request` messages from the bridge. Expect a remote turn to queue like a typed one (section 1), and to
  show up on stdout as an ordinary turn; whether it carries `isReplay` or any marker of where it came from is unknown.
- **Permission prompts.** The bundled code registers hooks on every control request the CLI sends to the host
  (`setOnControlRequestSent`, `setOnControlRequestResolved`) and, when the host resolves one, sends the bridge a
  `control_cancel_request` for it. That reads as: a `can_use_tool` prompt goes to both the extension's card and the
  remote surface, the first answer wins, and the other side is told to drop its copy. If the remote side answers
  first, the extension most likely receives a `control_cancel_request` (`{"type":"control_cancel_request",
  "request_id":"…"}`) on stdout for the card it is showing. The chat closes the card on it and never answers it. The same
  event comes when what asked was stopped (section 6). So with Remote Control on, the card says that it was answered
  there, unless its subagent's `stopped` notification comes within 2 s.
- **The first-use confirmation.** The code has a path that refuses with "Remote Control asks for a one-time
  confirmation before it's first enabled, and this session can't show it. Run /remote-control from an interactive
  Claude Code session." It did not trigger here, likely because this account had already used Remote Control. A build
  must show the error text of a failed `control_response` (`subtype: "error"`) as it comes, since that is where this
  and the org-policy refusals ("Remote Control is turned off for your organization") would arrive.

### For the build

1. **On:** send `{"subtype":"remote_control","enabled":true}`, show `session_url` (with a copy button) from the
   reply, and show plainly that the session is reachable remotely. Treat `bridge_state` as status only.
2. **Off:** send `enabled: false` and clear the link. Send it before closing stdin too, so the log does not keep a
   stale `bridge-session` record.
3. **`/rc` and `/remote-control` typed in the box** should be caught by the extension and turned into the request, since
   sent as a turn they are refused.
4. **Restarts drop it.** Re-send on the next process if the user had it on, or show it as off.
5. **Handle `control_cancel_request`** by closing the matching permission card.
6. **Skip `system`/`post_turn_summary`** and the `bridge-session` log record, like any other unknown type.

## 11. Plan usage limits: `rate_limit_event` and the `get_usage` control request

Finding for SA-83, tested on 2026-11-28 against the same `2.1.332`, in a fresh throwaway folder and session, `haiku`,
`--setting-sources project`. Every id, time and figure below is a placeholder.

The terminal's status line gets its 5-hour figure from the statusLine payload's `rate_limits.five_hour.used_percentage`.
A stream-json process never receives that payload, but it has two sources of the same figures.

### `rate_limit_event`

```json
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1790000000,"rateLimitType":"five_hour","overageStatus":"rejected","overageDisabledReason":"out_of_credits","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0.12,"resetsAt":1790000000,"status":"allowed"},"seven_day":{"utilization":0.34,"resetsAt":1790500000,"status":"allowed"}}},"uuid":"<uuid>","session_id":"<session-id>"}
```

- **Windows:** `unifiedWindows` holds one entry per window: `five_hour` and `seven_day` here. Each has `utilization`
  (**a fraction, 0 to 1**), `resetsAt` (**Unix seconds**) and `status` (`allowed`; the CLI's schema also has
  `allowed_warning` and `rejected`).
- The top level repeats the window that binds now (`rateLimitType`, `resetsAt`, `status`), and the CLI's schema allows
  a top-level `utilization` too. An older or slimmer event with no `unifiedWindows` can be read from those alone.
- `overageStatus`, `overageDisabledReason` and `isUsingOverage` are about paid extra usage beyond the plan.
- **It is not sent every turn.** The CLI's schema describes it as "emitted when rate limit info changes". In a
  two-turn run it came once, in the first turn, just before its `result`; the second turn's figures had not changed
  and it sent none. So a chat cannot tell from the stream alone that a figure is still current.

### `get_usage`: the same figures on request

The `init` event lists a capability `get_usage_detached_v1`, and the CLI takes a control request for its `/usage`
data. It works **with no user turn and no `--resume`**: in a process started with no session, this was answered in
under a second, no session log was written, and closing stdin then let the process exit with code 0.

```json
{"type":"control_request","request_id":"usage-1","request":{"subtype":"get_usage","skip_behaviors":true}}
```

```json
{"type":"control_response","response":{"subtype":"success","request_id":"usage-1","response":{"session":{"total_cost_usd":0,"…":"…"},"subscription_type":"<plan>","rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":12,"resets_at":"2026-09-21T14:13:20.000000+00:00","limit_dollars":null,"…":"…"},"seven_day":{"utilization":34,"resets_at":"2026-09-27T09:06:40.000000+00:00","…":"…"},"seven_day_opus":null,"seven_day_sonnet":null,"…":"…","limits":[{"kind":"session","group":"session","percent":12,"severity":"normal","resets_at":"…","is_active":true},{"kind":"weekly_all","group":"weekly","percent":34,"…":"…"}],"model_scoped":[{"display_name":"<model>","utilization":0,"resets_at":"…"}],"extra_usage":{"…":"…"}},"behaviors":null}}}
```

- Here **`utilization` is a percentage, 0 to 100**, and `resets_at` is an ISO date. That differs from the event.
- `rate_limits` has many more keys than the two windows, most of them `null` and named with internal code names.
  `seven_day_opus` and `seven_day_sonnet` are the older per-model weekly windows. `limits[]` is the usage endpoint's
  list of limits, and `model_scoped` the per-model weekly ones Claude Code picks out of it (see "Per-model weekly
  limits (SA-162)" below).
- `skip_behaviors: true` skips a scan of every local transcript from the last seven days, which the reply's
  `behaviors` section needs and a usage meter does not.
- `rate_limits_available: false` (an API-key login, for one) means there is nothing to show. See "How the login is
  billed" below for how an API key is told apart from a subscription with no figures, and for a plan billed by usage.

### Outside a running chat

The session log has none of this: no record in it carries `rate_limit_info`, `utilization` or a reset time, and
nothing under `~/.claude` was found that keeps the figures. So a transcript with no chat running can only show the
last figure the extension saw, with its age, or start a short-lived `claude -p --input-format stream-json` process just
to send `get_usage` (see above). The extension does the first on its own, and the second when the user clicks
**Check now**, or by itself when the last figure is old and a transcript is in view (both below).

### What the transcript view already shows of the status line

| Status-line item | Transcript view |
|---|---|
| Working folder | The folder chip |
| Model | The model chip and the top bar, from the assistant records' `message.model` |
| Effort | Shown after the model. Assistant records carry `effort` (and `perTurnEffort`), and the `api-request` record has `params.output_config.effort` |
| Cache timer: time left on the cache | The Prompt cache tile and the top bar count down from the last request's time and its cache TTL |
| Cache timer: time since the last message | **Missing.** Added to the Prompt cache tile as "last request Nm ago" |
| Context bar and % | The Context tile (bar and %) and the top bar |
| Tokens in and out | The Tokens tile and the top bar, input counted as input + cache writes + cache reads |
| 5-hour limit bar and % | **Missing.** Added, with the weekly window, from the two sources above |

### What the chat does with this (SA-83)

1. Reads every `rate_limit_event` in a Chat here process as the newest figures.
2. After a turn's `result`, sends `get_usage` (`skip_behaviors: true`) when it last asked more than 30 seconds ago, so
   each turn confirms the figures even when no event came. A failed or `rate_limits_available: false` reply is ignored.
3. Keeps the newest figures for the whole window and across restarts, with the time they were read, and shows them in
   every Claude Code transcript: the 5-hour and weekly used % with a bar, coloured green under 50%, yellow under 80%
   and red from 80% up, and when each resets. A window whose reset time has passed shows as reset (`5h reset` in the
   top bar), never its old figure, which no longer holds; that holds after a reload too, with no new figures
   (`limitsView` marks it `reset`, and the page marks one whose reset passes while it is open). Figures not read in
   the last minute say how old they are.
4. Reads only the windows it knows (`five_hour`, `seven_day`, and `seven_day_<model>`), so the code-named keys are
   skipped, and treats a value that is not a number as missing. Since SA-162 it also reads `model_scoped` (below).

### Check now: `get_usage` with no chat running (SA-89)

The Plan usage line has a **Check now** button, and when no figures have been read it is the whole line ("Plan usage
Check now"). The same check also runs by itself (SA-128) when all of these hold: a Claude Code session's transcript
is open and visible, figures have been read (none read yet is never checked by itself), the newest figures from any
source are older than `USAGE_AUTO_CHECK_MS` (15 minutes), and no check, by itself or Check now, started in that time.
The window looks every `USAGE_AUTO_LOOK_MS` (a minute) and each time a transcript is drawn. Only one check runs at a
time (`UsageChecker.busy`). With no Claude Code found it starts nothing and says so in the output channel only; a
check by itself that fails puts no reason on the line either. A click (`src/usageCheck.ts`):

1. Makes a new empty folder for this check, `fs.mkdtempSync(<os.tmpdir()>/sessionsai-usage-)`, and starts one process
   in it, with no `--resume`. It never starts in `os.tmpdir()` itself: on Linux that is `/tmp`, which every user can
   write to, and a `.claude/settings.json` (or `.mcp.json`, `CLAUDE.md`) planted there would load, with its hooks
   running and no trust prompt in `-p` mode. The new folder is empty and only this user can open it (mode 0700 on
   POSIX). It is removed once the process has gone, whatever the outcome.

   ```
   claude -p --input-format stream-json --output-format stream-json --verbose
          --no-session-persistence --strict-mcp-config --setting-sources user --settings <SHORT_CHECK_SETTINGS>
   ```

   - No `--resume` opens no session, and `--no-session-persistence` writes none.
   - `--setting-sources user` reads the user's settings, as a chat does (SA-775). An `apiKeyHelper` there, or an `env`
     block with a key or a cloud provider, decides the login. The check used `project` before, which reported "no key in
     use" for such a login and turned the API spend line a chat had found back into Plan usage. An `apiKeyHelper` runs on
     each check. The check's empty folder is no project, so it has no project settings, and no session's own folder is
     involved.
   - `--settings` turns the user's hooks off for this process only, and sets `awsAuthRefresh`, `awsCredentialExport`,
     `gcpAuthRefresh`, `otelHeadersHelper`, `customHeadersHelper` and `proxyAuthHelper` to `""`, which counts as not set.
     Tried with `2.1.357` and a settings file whose commands each write a marker file: without those, `initialize` alone
     started `awsAuthRefresh`, `awsCredentialExport` (Bedrock), `gcpAuthRefresh` (Vertex) and `otelHeadersHelper`
     (telemetry on), and on Bedrock `customHeadersHelper`; with them none ran, and the provider was still named.
     `proxyAuthHelper` ran in neither case. A sign-in command may open a browser, and a check starts by itself. Managed
     settings win over `--settings`, so one set there still runs. The chips' and the `/` menu's probes start with the
     same settings (`SHORT_CHECK_SETTINGS` in `src/shortCheck.ts`; SA-842).
   - `--strict-mcp-config` with no `--mcp-config` starts no MCP server.
   - The login is still the user's, so the figures are the account's. `--bare` is not used: it skips keychain reads,
     which a subscription login needs.

2. Writes `initialize` (`usage-check-initialize-N`, for the login's `account`, SA-160) and `get_usage`
   (`skip_behaviors: true`) to stdin at once, without waiting for any output. When tried with `2.1.332`, the
   `control_response` was the first stdout line, after about a second, and there was no `init` or other event before
   it, since no turn runs.
3. Takes the `control_response` with its own request id (`usage-check-N`) as the answer and skips every other line.
   A reply with plan figures settles it at once. One without waits for the `initialize` reply too, up to 2 s
   (`USAGE_CHECK_ACCOUNT_WAIT_MS`), since only the account tells an API key from a subscription's setup-token (next
   section). Then it closes stdin, and the process exits with code 0. One still running 3 s later is killed.
   Claude Code does not wait for an `apiKeyHelper` to exit, and leaves it running. So stdin is closed only once one of
   two things says that none is running (`CheckProcess` in `src/shortCheck.ts`): `get_settings`, asked after the answer,
   has no `apiKeyHelper` in its `effective` settings, or the login's `account` names the helper as `apiKeySource`, which
   it does once the helper has exited, also when it failed (tried with `2.1.357` and helpers that take 1 and 2 s). Until
   then stdin stays open for up to 5 s more (`SHORT_CHECK_HELPER_MS`), so that a helper that saves a renewed token is not
   cut off, and `initialize` is sent again every 0.5 s; the usage line already has its answer. After the 5 s, or when the
   window closes, Claude Code is killed with everything it started (`spawnUsageCheck`: `taskkill /T` on Windows, the
   process group elsewhere). Stderr after a kill is not logged, since Claude Code calls the killed helper failed.

   On Bedrock, on Vertex and with `ANTHROPIC_API_KEY` in the environment, Claude Code starts a helper that is set too, but
   `account` names the provider or that key, before and after the helper has ended. So with a helper set, those checks
   always take the 5 s and end with the kill, and the output channel says only that a helper may still have been running.
   So does a check whose `initialize` or `get_settings` is refused. Tried with `2.1.358` and helpers that end at once,
   take 4 s and never end, on each of these logins, with a setup-token and with the helper alone: nothing was left
   running and no folder was left, for this check and for the two probes of sections 16b and 18. A killed Claude Code
   leaves its `sessions/<pid>.json` behind, which its next start removes.

   One exception: if Claude Code itself exits while a helper runs, the helper is not ended, since on Windows a tree can't
   be ended once its parent has gone. No such exit was seen.

   A folder that cannot be removed yet is tried again 2 s later and at each check, which also removes empty ones over 10
   minutes old (`removeOldCheckDirs`).
4. Stores and broadcasts the figures as a chat's are (step 3 above). On failure the old figures stay, and the line
   shows the reason for 15 s, on one line and cut to 120 characters (the output channel has the whole of it):
   - the CLI was not found or would not start;
   - an error reply (an older CLI: `Unsupported request: get_usage`);
   - no plan figures, from a login that is neither billed through the API nor by usage (next section): a
     subscription whose token has no profile scope, such as a setup-token, says "This login has no plan usage limits
     to show." A login billed through the API or by usage is an answer, not a failure;
   - an exit before the answer, with the last stderr line. Claude Code puts a failing helper's own stderr after
     `apiKeyHelper failed: exited N:`, so from such a line on only "apiKeyHelper failed" is kept, here and in the output
     channel;
   - no answer within 20 s, after which the process is killed.

While a check runs, every Claude Code tab's button reads "Checking…" and is disabled, and a click that still gets
through starts nothing. Closing the window kills a check's process that is still there, whether it has answered or
not: the checker keeps hold of each process until its exit arrives, so one that has answered but not exited yet is killed too.

### Per-model weekly limits (SA-162)

Findings for SA-162, against `2.1.337`, from the CLI's bundled schema and code (the `get_usage` reply is built in the
same function as before; `/usage` draws the same data), and the sanitized Pro reply recorded on SA-161 (values masked).
No real Max reply was seen, so what a Max plan's per-model limit looks like comes from the code alone. Every value below
is a placeholder.

`get_usage`'s `rate_limits` has five fields about limits beyond the two windows:

- **`limits[]`**: the claude.ai usage endpoint's list, passed through: `{kind, group, percent, percent_precise?,
  severity, resets_at, scope, is_active}`. It **repeats the 5-hour and weekly windows** (`kind: "session"` and
  `"weekly_all"`, `scope: null`), and holds a per-model weekly limit as `kind: "weekly_scoped"` with
  `scope.model.display_name`. Other kinds may appear.
- **`model_scoped`**: `[{display_name, utilization, utilization_precise?, resets_at}]`. Claude Code builds it from
  `limits[]`: only entries with `kind === "weekly_scoped"` and a string `scope.model.display_name`, and only for models
  in a server-controlled allowlist (`tengu_usage_overage_included_models`), with `percent` as `utilization` (a
  percentage) and `resets_at` as an ISO date (Unix seconds are converted). The schema: "Per-model weekly windows from
  the server limits[] array, filtered by the overage-included-models allowlist. Additive: absent when nothing is known
  about them (an answer served from cached data, or rows the allowlist hides); an empty array means the endpoint itself
  answered and listed no per-model weekly window at all". So it **never holds the 5-hour or weekly window**.
- **`seven_day_opus`, `seven_day_sonnet`**: the older named windows, the same shape as `seven_day`. Null in the real Pro
  reply. Nothing in the code derives them from `limits[]` or `model_scoped`, or the other way round, so whether the
  server would fill both for one model is not known.
- **`weekly_scoped_shares`** (`{limit_index, used_percent_of_weekly, allowance_percent_of_weekly}`) and
  **`seven_day_breakdown`** (`{as_of, window_started_at, rows: [{key, display_name, percent, percent_of_limit}]}`): how
  the weekly usage splits by model, not limits of their own. Not read.

Claude Code's own `/usage` draws, in order: "Current session" (`five_hour`), "Current week (all models)" (`seven_day`),
"Current week (Sonnet only)" (`seven_day_sonnet`, for Max, Team and an unknown plan only), then one "Current week
(<display_name>)" per per-model limit. It builds those rows straight from `limits[]`, with the same filter as
`model_scoped` (`kind === "weekly_scoped"` and the same `tengu_usage_overage_included_models` allowlist), so they come
to the same rows as `model_scoped`. It skips a row whose utilization is null and draws one at 0 as "0% used". It never
draws `seven_day_opus`. The allowlist's default is `["Fable", "Fable 5", "Fable 5.1"]` (empty in one code path), so the
per-model row a Pro plan gets is most likely "Current week (Fable)".

**One source of truth.** The extension reads `model_scoped` for per-model limits, and keeps reading the named
`seven_day_<model>` windows as before (rate_limit_events can update those). It never reads `limits[]`, which would
repeat the two windows.

**Seen in a real reply** (SA-484, `2.1.354`): the Fable weekly limit came as a `weekly_scoped` entry in `limits[]` and
as `model_scoped: [{display_name: "Fable", utilization, utilization_precise, resets_at}]`, both at 0, with
`seven_day_opus` and `seven_day_sonnet` null and no `seven_day_fable` key. `scripts/usage-now.mjs` reads
`model_scoped` too, with two differences from the extension: it shows a limit at 0%, and it falls back to the
`weekly_scoped` entries of `limits[]` when `model_scoped` is absent. That fallback can show a limit Claude Code itself
hides, since `model_scoped` is also absent when its allowlist hides the rows.

**What the extension does** (`limitsFromUsageReply` in `src/usageLimits.ts`):

1. Each `model_scoped` entry with a non-empty `display_name` (whitespace collapsed, cut to 40 characters) and a number
   in `utilization` (or else `utilization_precise`) becomes a window `model:<display_name>`, clamped to 0-100, with its
   reset. A second entry with the same name, a null or non-number figure, and anything that is not an object are
   skipped. So is an entry the line would show as 0% (under 0.5 after clamping, as the page rounds): unlike `/usage`,
   which draws a 0% row, SessionsAI shows a per-model limit only once it has some use (user, 2026-12-05), and a later
   reply with it back at 0% takes the row off (step 2). They are added only to a reply that has a named window:
   per-model windows alone are not plan figures and do not change how the login is taken to be billed.
2. A reply that carries `model_scoped` as an array (even empty) says which per-model windows there are, so merging it
   drops stored ones it leaves out (`modelScoped`, never stored). A reply without it, and a rate_limit_event, keep them
   until their reset passes.
3. `limitsView` leaves out a `model_scoped` window for a model that also has a named window (`seven_day_opus` beside
   "Opus" or "Opus 4.5", compared by the name's first word), so a limit never shows twice.
4. The page draws it after the weekly window (and after any named per-model window) as "Weekly <display_name>", with
   the % in the windows' colours, a bar and when it resets, and a tooltip saying it is for that model only. The row may
   wrap between its parts and a long name is cut with an ellipsis. The top bar's item stays on the first window.
5. With `model_scoped` absent, null, empty or only at 0%, the line is as before. A real Pro reply's `model_scoped` had
   one entry, so a Pro line gains that row once that model has been used that week; `/usage` shows it at 0% as well.

### How the login is billed (SA-160)

Findings for SA-160, against `2.1.333`, from four sources: the check command line above run with no turn in a
throwaway `CLAUDE_CONFIG_DIR`, once with `ANTHROPIC_API_KEY` set to a made-up key and once with
`CLAUDE_CODE_OAUTH_TOKEN` set to a made-up `sk-ant-oat01-` token (nothing could be billed; neither request calls the
model); the CLI's bundled schema and code, where `initialize`'s `account` and `get_usage`'s reply are built; and
sanitized replies the user ran on a real Pro login and on a real Claude Enterprise login billed by usage (billing
descriptors only, every other value masked). Every value below is a placeholder.

**`initialize`'s `account`.** Built from the login in use. For a cloud provider every field but `apiProvider` is
absent. `tokenSource` is set for a setup-token, and otherwise only when the login is not a claude.ai subscriber.
`apiKeySource` is set only when an API key is in use. `subscriptionType` is the plan's display name, and is set only
for a claude.ai subscriber.

| Login | `account` |
|---|---|
| API key (`ANTHROPIC_API_KEY`) | `{"tokenSource":"none","apiKeySource":"ANTHROPIC_API_KEY","apiProvider":"firstParty"}` (`tokenSource` is `claude.ai` when a claude.ai login is also stored, but the key is what is used) |
| Console login (`/login`, a key Claude Code made and stores) | `{"email":…,"organization":…,"tokenSource":"none","apiKeySource":"/login managed key","apiProvider":"firstParty"}` (from the code) |
| A key from `apiKeyHelper`, once it has returned | `{"tokenSource":"apiKeyHelper","apiKeySource":"apiKeyHelper","apiProvider":"firstParty"}` (`2.1.357`, a made-up key, `initialize` sent 3 s after the start) |
| The same, before it has returned | `{"tokenSource":"apiKeyHelper","apiProvider":"firstParty"}` (`2.1.357`). `initialize` does not wait for the helper, so when it is sent at the start even an `echo` is mostly this. The same beside a stored claude.ai login |
| No login at all | `{"tokenSource":"none","apiProvider":"firstParty"}` (`2.1.357`) |
| Bedrock, Vertex, Foundry | `{"apiProvider":"bedrock"}` (`vertex`, `foundry`, …; from the code and the schema's enum) |
| Subscription with a setup-token (`CLAUDE_CODE_OAUTH_TOKEN`) | `{"tokenSource":"CLAUDE_CODE_OAUTH_TOKEN","apiProvider":"firstParty"}` |
| Pro or Max (claude.ai login) | `{"email":…,"organization":…,"subscriptionType":"Claude Pro","apiProvider":"firstParty"}` |
| Claude Enterprise (claude.ai login), billed by usage | `{"email":…,"organization":…,"subscriptionType":"Claude Enterprise","apiProvider":"firstParty"}` |

A turn's `init` carries the same `apiKeySource` (`none` when no key is in use).

**`get_usage`.** `subscription_type` is the claude.ai plan (`pro`, `max`, `team`, `enterprise`), and is null for
any other login. `rate_limits_available` is true only for a claude.ai subscriber whose token has the profile scope.

- An API key, a Console login, a key from `apiKeyHelper`, a cloud provider, **and a setup-token subscription** all
  reply `"subscription_type": null, "rate_limits_available": false, "rate_limits": null`. A setup-token has the
  inference scope only, and an OAuth token from the environment carries no plan, so it does not name one. This
  reply alone cannot tell an API key from a subscription: only the `account` can (`apiKeySource`, `apiProvider`).
- A stored claude.ai login whose token lacks the profile scope names its plan, with `rate_limits_available: false`.
- Pro or Max: the windows as above, and `rate_limits.extra_usage` and `rate_limits.spend` (below) with numbers
  **even when extra usage is off** (`is_enabled: false`, `enabled: false`, a `disabled_reason` on both). Neither
  block counts by being there.
- Claude Enterprise billed by usage: `subscription_type: "enterprise"`, `rate_limits_available: true`, and **every
  window null**, with `limits: []`. The spend comes in two blocks, both on (`is_enabled: true`, `enabled: true`):
  - `extra_usage`: `{is_enabled, monthly_limit, used_credits, utilization, currency, decimal_places, disabled_reason,
    spend_limit_reached, …}`. The amounts are in minor units of `currency` ("cents for USD", says the schema), and
    `utilization` was null.
  - `spend`: `{used: {amount_minor, currency, exponent}, limit: {amount_minor, currency, exponent}, percent, severity,
    enabled, disabled_reason, disclaimer, …}`. An amount is `amount_minor / 10^exponent`.
- No reset time comes with either block. `monthly_limit` is named monthly, and Claude Code's own `/usage` draws Team and
  Enterprise extra usage ("Usage credits") as starting again on the 1st of the next month. Which moment of the 1st is
  in "The month boundary (SA-185)" below: 00:00 UTC, not local midnight.
- `rate_limit_event`: none is sent for an API key, but its absence proves nothing, since a subscription's events come
  only when the figures change.

An API-billed login has no spend figure anywhere: `rate_limits` is null, `session.total_cost_usd` is the check
process's own session ($0), and a Console organisation's spend limit needs the Admin API (an admin key) to read.

**How the extension decides** (`billingFrom` in `src/loginBilling.ts`, from a successful `get_usage` reply and the
process's `account`, or its `init`'s `apiKeySource` when `initialize` gave none):

1. Plan figures in the reply: `plan`, with the plan's extra usage while it is on (SA-161, below).
2. `apiProvider` other than `firstParty`: `api` (a cloud provider).
3. A plan named, `rate_limits_available` not false, `rate_limits` an object, and no windows: `usage`. Not for `pro`
   or `max`, which always have windows. Claude Code's figure is read from `spend`, or else `extra_usage`, only while
   one is on or `spend_limit_reached` is set (`spendFromUsageReply`).
4. No plan named, `rate_limits_available: false`, and an API key in use (`apiKeySource` set and not `none`, or `tokenSource`
   `apiKeyHelper`): `api`,
   named after the source: API key, Console login, API key from apiKeyHelper.
5. Anything else, a setup-token subscription among them, decides nothing: the line is the plan line as before
   (with no figures, the compact "Plan usage · Check now" row), and Check now says "This login has no plan usage
   limits to show."

**What the extension does with it.**

1. Check now, a check by itself, or a chat's `get_usage` after a turn records the billing it decided (globalState
   `usageBilling`, `{ billing, kind, reported?, at }`, the newer of two windows' winning). Plan figures from a
   `rate_limit_event` turn a stored `api` into `plan` (an API key gets no events), but leave `usage` to `get_usage`.
   Neither `api` nor `usage` is a failure: Check now shows no reason for them. A reply that decides nothing,
   with `rate_limits_available: false`, from an `account` that plainly has no API key in use (`apiProvider`
   `firstParty`, no key as in 4 above: a setup-token subscription) records `plan` with no kind
   (`noApiKeyInUse`), from Check now, a check by itself or a chat's `get_usage` alike, over a stored `api` or `usage`
   or nothing stored; a stored `plan` is kept. Without that, an API key used before on this computer would keep the
   spend line after a switch to a setup-token, whose check never succeeds, and so would a spend limit set in the
   setting (item 4). A later `api` or `usage` result replaces it as any other does. One exception (SA-775): an `api`
   that only a chat has found is stored with `fromChat`, and a check that finds no login at all leaves it, since the key
   may be set in a project's own settings, which a check does not read (`learnedBilling`, `noKeyOverrides`). A check that
   finds the same API login clears the mark. A check that finds another login, such as a setup-token, counts
   (`otherLoginInUse`), and so does a chat that finds no key. A check that finds plan figures still
   makes it a plan. So with a subscription or a setup-token, and a key only in a project's settings, the line can go back
   and forth.
2. While the billing is `api` or `usage`, the Plan usage line becomes a spend line: "API spend" or "Usage spend",
   then the kind detected ("API key", "Console login", "Claude Enterprise, billed by usage"), with a tooltip saying
   why there are no plan windows.
   - With Claude Code's figure (`usage`): that amount, in its currency, against its limit and `percent`, labelled
     "per Claude Code", with `spend.disclaimer` in the tooltip. With no limit reported, the amount alone: neither the
     local sum nor the setting is mixed in. `severity` is not read: the bar uses the plan windows' thresholds.
   - Otherwise this month's spend, summed from the cost the extension already works out per Claude Code session and
     request (`usage.monthly`, by UTC month, at Claude API list prices), for the current month in UTC (`monthSpend` in
     `src/apiSpend.ts`, SA-185), labelled "on this computer". Copilot CLI and VS Code Chat sessions are left out.
3. The setting's limit is `claudeSessions.apiSpendLimitUsd` (0, the default, means none). With a limit, the line has
   a bar and a % coloured as the plan windows are, and when the month starts again; without one, the amount and a link
   to the setting. The top bar's item shows `mo 25%`, or `mo $12.50` with no limit.
4. With no billing learned and no figures read (before the first check), a limit set in the setting is taken to mean
   an API-billed login, and the spend line shows at once, with no kind.
5. A check by itself runs for a login billed through the API or by usage as it does for old plan figures (every 15
   minutes while a transcript is in view), which brings Claude Code's figure up to date, and brings the plan windows
   back after a switch to a subscription.

### A plan's extra usage (SA-161)

Findings for SA-161, against `2.1.333`, from the CLI's bundled schema and code and the sanitized Pro reply above (extra
usage off). No reply with extra usage on was seen from a real Pro or Max login, so that case comes from the schema and
the code alone.

- **The schema** (`get_usage`'s response type) types only `rate_limits.extra_usage`: `{is_enabled: boolean,
  monthly_limit: number | null, used_credits: number | null, utilization: number | null, currency?: string | null}`,
  nullable and optional. Everything else in `rate_limits`, `spend` among it, is the claude.ai usage endpoint's reply
  passed through, so its shape is only what the real replies showed (SA-160, above).
- **Claude Code's own `/usage`** draws `extra_usage` as "Usage credits" for `pro`, `max`, `team` and `enterprise`
  alike. While `is_enabled` is false it shows nothing, or with a feature flag a line saying credits are off. The one
  exception, for Pro and Max behind a flag, is a reached limit with a monthly limit: `!is_enabled && !(reached &&
  monthly_limit)` hides the block, reached being `spend_limit_reached` or `disabled_reason` `org_spend_cap_reached`.
  With `monthly_limit: null` it reads "Unlimited" for Pro and Max (the amount spent for Team and Enterprise), and
  returns before any reached text is built, so it never says "reached" without a limit. Otherwise a bar at
  `utilization`, or `used_credits / monthly_limit`, "X / Y spent", resetting on the 1st of next month, and "You've hit
  your monthly spend limit" when reached. It does not read `spend` or `severity`. Strictly, its reached (`U`) is
  computed only for Pro and Max with that flag on, so a Team or Enterprise seat never sees the reached line there.
- **`disabled_reason` values in the 2.1.333 bundle** (SA-176), and which of them count as the limit reached. `/usage`
  counts only `org_spend_cap_reached`. Elsewhere in the bundle:
  - `org_spend_cap_reached`: the org's usage credit cap is reached. Counted as reached everywhere.
  - `org_level_disabled_until`: grouped with `org_spend_cap_reached` by the fast-mode notice ("usage credit limit
    reached") and the rate-limit messages, and `/usage-credits` (Team and Enterprise) counts it as reached unless
    `spend_limit_reached` is explicitly false. The rate-limit headers even rename `org_spend_cap_reached` to it. `/usage`
    does not count it, so neither does the extension.
  - `out_of_credits`: prepaid credits are used up ("You're out of usage credits"). Not a monthly limit, so not reached.
  - Off, and not reached: `org_level_disabled`, `org_service_level_disabled`, `member_level_disabled`,
    `seat_tier_level_disabled`, `seat_tier_zero_credit_limit`, `member_zero_credit_limit`, `group_zero_credit_limit`,
    `overage_not_provisioned`, `no_limits_configured`.

**What the extension does** (`extraUsageFromUsageReply` in `src/loginBilling.ts`):

1. A reply with plan windows records `plan` as before, now with `reported`: Claude Code's figure, read as for a seat
   billed by usage (`spendFromUsageReply`: `spend`, or else `extra_usage`), only while extra usage is on: `enabled` or
   `is_enabled`, and no `disabled_reason` on either block (a reason counts as off, whatever `enabled` says). Both blocks
   come with numbers when off, so neither counts by being there. When `spend` gives no limit in the figure's currency
   (missing, 0, or another currency), the limit comes from `extra_usage.monthly_limit` (with `decimal_places`, and
   `utilization` as the %) when that block's currency is the figure's (SA-176).
   - **Reached** is `spend_limit_reached`, or `disabled_reason` `org_spend_cap_reached` on either block (SA-176), and
     it marks the figure `reached` **only when the figure has a monthly limit**, as `/usage` does. Reached with extra
     usage on and no limit is the amount alone.
   - One case shows while off, as `/usage` does (user's choice, 2026-12-01): reached with a monthly limit gives a
     reached figure, because the server may turn extra usage off once the limit is hit, which is when "reached"
     matters. Reached while off with no monthly limit is no figure.
   - A stored figure marked reached with no limit (from an older build) is read back without the mark
     (`normalizeBilling`).
   - The extension marks reached for any plan with windows, not only Pro and Max as `/usage` does: the row already
     shows for Team and Enterprise seats with windows (user's choice on SA-161).
2. The figure travels with the billing (globalState `usageBilling`), not with the windows: only `get_usage` carries it,
   and a `rate_limit_event` that updates the windows leaves it as the last reply gave it. The page gets it as
   `extra` in the `limits` view, with the read time and `resetsAt`: 00:00 UTC on the 1st of the month after it was
   read, or the reset a `rate_limit_event` reported (`monthReset`, next section). A figure read last month shows as
   reset, as a window past its reset does.
3. The Plan usage line adds **Extra usage** after the windows: the %, a bar coloured by the windows' thresholds, "$12.50
   of $50.00" and when it resets; the amount alone with no limit; "reached" and a full red bar at the limit.
   `spend.disclaimer` goes in the tooltip. `severity` is not read. The row may wrap between its parts in a narrow
   editor. The top bar's item stays on the first window, and shows the extra usage (`extra 25%`) only when every
   window has reset or none are known.
4. With extra usage off or absent (and not the reached case in point 1), the reply records `plan` with no figure, and
   the line is the windows alone, exactly as before. That change of billing re-sends the `limits` view, so turning
   extra usage off takes the row away at the next check.

### The month boundary (SA-185)

Findings for SA-185, against `2.1.333`, from the CLI's bundled schema and code, and from what the user saw in Claude
Desktop on a Claude Enterprise login billed by usage: "$0 of $250 spent · Spend limit · Resets Thu, Dec 31, 5:00 PM
MST". 5:00 PM MST on Dec 31 is **00:00 UTC on Jan 1**.

**What Claude Code reports.**

- `get_usage`: no reset time for a monthly figure. `extra_usage` and `spend` carry none (above), and the windows'
  `resets_at` are for the 5-hour and weekly windows only.
- `initialize`: nothing about resets.
- `rate_limit_event`: `rate_limit_info.overageResetsAt`, **Unix seconds**, optional. The schema types it as an
  integer, beside `overageStatus` and `overageDisabledReason`. The CLI fills it from the API's
  `anthropic-ratelimit-unified-overage-reset` response header, and its own messages use it ("You're out of usage
  credits · resets …"). It is the only reset time Claude Code passes on for paid usage beyond the plan. It comes only
  in an event, so only from a chat (or a check that runs a turn, which Check now does not), and only when the API sent
  the header. The schema says the event is "always absent for API-key, Bedrock, and Vertex sessions". The refusal
  records (`usage_limit_reached`, `model_requires_usage_credits`) carry it too, read from the same headers.
- Claude Code's own `/usage` does **not** use it for "Usage credits". It draws the reset as
  `new Date(now.getFullYear(), now.getMonth() + 1, 1)`, which is local midnight on the 1st. That disagrees with Claude
  Desktop for anyone not in UTC.

**The boundary for each figure.**

| Figure | Boundary |
|---|---|
| Enterprise or Team spend limit (`usage` billing, "Usage spend" per Claude Code) | 00:00 UTC on the 1st, from Claude Desktop's wording above. `overageResetsAt` from an event when one came |
| Pro or Max extra usage ("Extra usage") | Taken to be the same: the same `extra_usage` block, the same overage headers. `overageResetsAt` when one came |
| `claudeSessions.apiSpendLimitUsd`, the extension's own budget for the local sum | 00:00 UTC on the 1st. It stands in for a Console spend limit, and the Console's usage and cost figures are in UTC. One boundary for every monthly line also keeps them consistent |

**What the extension does.**

1. `monthReset(at, reported)` in `src/usageLimits.ts`: when a monthly figure read at `at` starts again. It is
   `reported` (the stored `overageResetsAt`) when that ends the cycle `at` falls in, and otherwise 00:00 UTC on the
   1st of the next month (`utcMonthStart` in `src/usage.ts`). It ends that cycle when it is after `at` and `at` is
   no earlier than one calendar month before it (same UTC day and time, or the last day of a shorter month). A
   reported time further off is not this figure's reset: the end of a suspension (`org_level_disabled_until`), or
   the next month's reset learned after the figure was read. A figure read on Oct 31 with Dec 1 reported later
   still ends on Nov 1, so on Nov 15 it shows as reset rather than as November's.
2. `limitsFromRateLimitEvent` keeps `overageResetsAt` on the figures (`UsageLimits.overageResetsAt`). An event with
   only that, and no window it knows, gives figures with no windows, which add nothing to the line. `mergeLimits` keeps
   the newest that is still to come, and `normalizeLimits` reads it back from globalState.
3. The Extra usage row resets at `monthReset(read time, overageResetsAt)`, and so does Claude Code's own figure on the
   Usage spend line. Once that has passed, the figure is last month's, and both read "reset" until the next check
   (SA-775).
4. The local sum always runs from 00:00 UTC on the 1st to the next one, whatever was reported. Its sum has to be split
   at the same moment. A local day cannot be split there: in UTC-7 the boundary falls at 5 PM. So `UsageCollector`
   also sums each request's cost by its UTC month (`usage.monthly`, `utcMonthKey`), and `monthSpend` reads that. The
   split is exact to the request, timed from when it was sent (`usage.ts`). `usage.daily` stays by local day for the
   overview.
5. The page says a monthly reset with the local day and time, as Claude Desktop does: "resets Dec 31, 5:00 PM" in
   UTC-7 and "resets Jan 1, 10:00 AM" in UTC+10 (`monthResetText` in `media/resetText.js`). The windows keep their
   shorter wording. The local sum's tooltip says that the month runs in UTC.

## 12. Images in a user turn

Finding for SA-74, tested on 2026-11-29 against the same `2.1.332`, each run in a fresh throwaway folder and a new
session (no `--resume`), `haiku`, `--setting-sources project --strict-mcp-config --replay-user-messages`. The images
were generated for the test: a PNG whose left half is blue and right half yellow.

**It works.** `content` takes an array of blocks, as the API does, and an `image` block carries the bytes in base64:

```json
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Which colour is on the left half of the attached picture, and which on the right?"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"<base64>"}}]},"parent_tool_use_id":null,"session_id":""}
```

The reply was "Left half is blue and right half is yellow." for a 64x64 PNG of 137 bytes, at $0.0045 for the turn. The
replay (`isReplay`) echoes the same blocks, with the log record's `uuid`, so a pending bubble is matched as for text.

**What the log gets.** The user record holds the blocks as sent, the image inline in base64, plus an `imagePasteIds`
list. Right after it comes a second user record, `isMeta: true` and `turnCompanion: true`, whose only text names a
copy Claude Code saved in its own temp folder:

```json
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Which colour …"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"<base64>"}}]},"uuid":"<uuid>","imagePasteIds":[1],"promptSource":"sdk","entrypoint":"sdk-cli","…":"…"}
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Image: source: <temp>\\<session-id>\\images\\1.png]"}]},"isMeta":true,"turnCompanion":true,"uuid":"<uuid>","…":"…"}
```

A prompt with an image pasted in Claude Code's terminal has the same blocks, text first, with `[Image #1]` written into
the text where the image went (seen in existing logs; only their shape was read).

**A large image is scaled down by Claude Code, not refused.** A 3000x2500 PNG of 6.4 MB (noise, so it would not
compress) was answered correctly at $0.0026. Claude Code re-encoded it before sending: the replay and the log both have
`"media_type":"image/jpeg"` and about 470 KB of image. So the log keeps the scaled copy, not the original.

**An ordinary one is not re-encoded, as far as the logs show.** The small PNGs of the probes here and in section 1 were
logged as sent. Of 53 images in the prompts of one machine's logs (2026-12-29, only media types and sizes read), 49 are
PNG, of 2 to 346 KB and up to 2,145 pixels on the longer side. The other 4 are JPEG of 217 to 471 KB, with 1,999 to 2,408
pixels. Whether each was sent that way can't be told from the log. The size at which Claude Code starts to scale wasn't
measured, and has changed between its versions.

### What the chat does with this

1. **Images go with Chat here in a Claude Code session only.** Pasting (Ctrl+V) or dropping an image file on the box
   adds a thumbnail with a remove button; the message then goes as text and image blocks (`userLine` in
   `src/claudeChat.ts`), or as image blocks alone when nothing was typed. Without images the line is the plain string,
   as before. Copilot CLI is refused with a note in the box (`docs/dev/copilot-chat.md`).
2. **Limits:** PNG, JPEG, GIF and WebP (what the API takes), at most 10 MB each, 8 per message, and 25 MB for all of
   a message's images together. Claude Code copes with larger images by scaling them, so the limits are for the
   extension's own path: the bytes cross the webview's message channel and stdin in base64 (a third larger again), and
   one message is one stdin line. 10 MB is well above any screenshot, and the 25 MB total keeps a full message to about
   35 MB of base64 rather than the 107 MB eight 10 MB images would make; a message that large was never tried against
   the CLI. An image over a limit, of another type, or past the eighth is refused in the box with a note saying why,
   and is not added; the rest of the message is untouched. Send checks the count and the total again, since messages
   taken back unsent can bring more back to the box than one message takes. The extension checks what the page sends
   once more (`chatImages`): the type, each size, the count, the total, and that the data is base64 (its characters,
   `=` only as end padding, and a length that is a multiple of 4). It refuses the whole message if any check fails,
   since the page's checks are not a guarantee.
3. **Drag and drop needs Shift.** VS Code hands a file drag over a webview to the editor area (so a drop opens the
   file) unless Shift is held, and then the view never sees it. With Shift held the drop reaches the box.
4. **Not kept across a reload.** The unsent text is kept in the tab's saved state, but the images are not: they can be
   megabytes, and that state is rewritten on every keystroke. The tab itself is kept while hidden
   (`retainContextWhenHidden`), so only a reload of the window drops them.
5. **Stop, End chat, or a start that fails** give a message's images back to the box with its text, as thumbnails.
6. **The pending bubble** says how many images went ("2 images") and does not draw them again. **The transcript**
   shows `[image]` (or `[2 images]`) after the prompt's text once the log has it, unless the text already has an
   `[Image #n]` from the terminal. A prompt of images alone is now a prompt of its own, titled by that placeholder;
   it used to be skipped, folding its reply into the turn before. The `isMeta` companion record is skipped, as every
   `isMeta` record without a known payload is.
7. **Thumbnails (SA-110).** The parser keeps, on each prompt entry, where its image blocks are (`images`: log line,
   block index, the line's byte offset and length in the file, the record's uuid, media type and size), never their
   bytes. The transcript draws a thumbnail per image in place of the placeholder, with no data; the page asks for an
   image (`loadImages`, by the `line.block` id it was drawn with) once its thumbnail is near the view, and the extension
   reads just that line's bytes from the log the tab was drawn from (`readLoggedImages`, SA-111: never the whole file,
   so a 48-image request on a 50 MB log reads about 1 MB), checks the uuid, the type and the base64, and sends a
   `data:` URI back. The offsets count UTF-8 bytes as on disk; a byte-order mark on line 0 and a `\r` before each `\n`
   are part of their line and trimmed before parsing. The parser counts them from the decoded text; a log with invalid
   UTF-8 (a line torn mid-character, decoded as U+FFFD) has the ranges taken again from its bytes, line by line
   (`fixImageRanges`), so the images after the torn line still load. It reads nothing else: an id the page was not drawn with gets no
   image. An image that cannot be read (log rewritten or cut short so the range no longer holds the record, block gone,
   another type, over 20 MB) shows `[image]`. The page keeps at most 60 images or 48 M characters of them, letting
   go of the least recently shown ones out of view first.

## 13. `/clear` sent as a turn

Finding for SA-115, tested on 2026-11-29 against the same `2.1.332`, in a fresh throwaway folder, `haiku`,
`--setting-sources project --permission-prompt-tool stdio`, once in a new session and once in a `--resume`d one. Each
run sent a turn, then `/clear`, then a turn asking what the first reply had been. All the sessions were deleted
afterwards.

**It is run, not refused, and it moves the process to a new session.** Unlike `/remote-control` (section 10), `/clear`
works in `-p` mode. It makes no API call. The stream, in order:

```json
{"type":"conversation_reset","new_conversation_id":"<uuid>","uuid":"<uuid>","trigger":"clear","user_message_uuid":"<uuid>","timestamp":"…","session_id":"<old-session-id>"}
{"type":"system","subtype":"background_tasks_changed","tasks":[],"uuid":"<uuid>","session_id":"<old-session-id>"}
{"type":"system","subtype":"init","session_id":"<new-session-id>","slash_commands":["clear","…"],"…":"…"}
{"type":"result","subtype":"success","is_error":false,"num_turns":0,"result":"","local_command":"clear","session_id":"<new-session-id>","total_cost_usd":0,"…":"…"}
```

- `conversation_reset` still carries the old `session_id`. Its `new_conversation_id` is **not** the new session id; the
  new id comes only in the second `init` and in the `result`.
- The process keeps running. The next turn goes to the new session, and the model had no memory of the first turn
  (it answered "unknown").
- The same happened in the `--resume`d process: the resumed session kept its id up to `/clear` (section 3), then
  the process moved to a new one.
- **`/reset` and `/new` are aliases**: the same events, with `local_command` `"reset"` and `"new"`. `/clear please`
  clears too, so words after the command do not stop it. A message that starts with `/clear` and goes on over several
  lines was not tried.

**What the logs get.** The old session's log gets nothing more. A new `<new-session-id>.jsonl` is written in the same
project folder. Its first records are bookkeeping, then the command itself, then the next turns:

```json
{"type":"derived-from","v":1,"sessionId":"<new-session-id>","sessions":[{"type":"claude_code_session","id":"<old-session-id>","via":"clear"}]}
{"type":"user","message":{"role":"user","content":"<local-command-caveat>…</local-command-caveat>"},"isMeta":true,"…":"…"}
{"type":"user","message":{"role":"user","content":"<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"},"…":"…"}
{"type":"system","subtype":"local_command","content":"<local-command-stdout></local-command-stdout>","…":"…"}
```

So a chat that sent `/clear` would go on writing a session the transcript tab is not showing, while the tab still
shows the old one, which no longer changes.

### For the build

Chat here does not send `/clear`, `/reset` or `/new` (or any of them with words after it) to Claude Code: the
command stays in the box, and the tab says why, with a **Continue in new session** button. Following the new session
instead would mean switching the tab, its file watcher and its chat state to a session id that the stream names only
after the fact, for a log the sidebar has not indexed yet, while Remote Control, waiting messages and permission grants
all belong to the process and not to a session. Continue in new session already starts a new session, with a handoff
of where this one left off.
`conversation_reset` and the second `init` are skipped like any other event the chat does not use, so a `/clear` that
reached the process another way would not crash the chat.

## 14. Claude's questions: AskUserQuestion

Finding for SA-114, tested on 2026-11-29 against the same `2.1.332`, with the chat's own flags (`--replay-user-messages
--permission-prompt-tool stdio`) plus `--setting-sources project --strict-mcp-config`, `haiku`, six throwaway sessions
in throwaway folders, all deleted afterwards. The prompt asked Claude to call AskUserQuestion with two questions, one
single choice and one multi-select, and then quote the tool result.

**The request.** AskUserQuestion is in `init`'s `tools`, and Claude Code asks the host about it through the same
`can_use_tool` request as any tool, with `requires_user_interaction: true` and no `permission_suggestions`:

```json
{"type":"control_request","request_id":"<request-id>","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","display_name":"AskUserQuestion","input":{"questions":[{"question":"Which colour should the label be?","header":"Colour","options":[{"label":"Red","description":"Label is red"},{"label":"Blue","description":"Label is blue"}],"multiSelect":false},{"question":"Which fruits go in the bowl?","header":"Fruit","options":[{"label":"Apple","description":"…"},{"label":"Banana","description":"…"},{"label":"Cherry","description":"…"}],"multiSelect":true}]},"tool_use_id":"toolu_…","requires_user_interaction":true}}
```

It came the same way with `--permission-mode` `default`, `auto` and `plan`: no mode answers it on the user's behalf.
A fork (`subagent_type: "fork"`) can ask too. Its request has the fork's `agent_id` and, with the fork in the background,
stays open when the turn ends, as any subagent's request does (section 6).
The `assistant` tool_use block's input also has a `caller` key (`{"type":"direct"}`), which the request leaves out.

**What each answer did:**

| Reply | Tool result Claude got | `tool_use_result` |
|---|---|---|
| Allow with `updatedInput` the input unchanged (**what Chat here did before SA-114**) | `The user did not answer the questions.` (not an error) | `{questions, answers: {}}` |
| Allow with `updatedInput: {questions, answers}`, an option's label per question, multi-select labels joined with `", "` | `Your questions have been answered: "Which colour should the label be?"="Red", "Which fruits go in the bowl?"="Apple, Banana". You can now continue with these answers in mind.` | `{questions, answers: {…}}` |
| The same, with an answer that is no option's label (free text) | `The user answered: "Which colour should the label be?"="Something else entirely: green". Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.` | as above |
| Deny with a `message` | `message`, as an error (`is_error: true`) | `"Error: <message>"`; listed in `permission_denials` |

So the answer is:

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<request-id>","response":{"behavior":"allow","updatedInput":{"questions":["…as asked…"],"answers":{"Which colour should the label be?":"Red","Which fruits go in the bowl?":"Apple, Banana"}}}}}
```

`answers` is keyed by each question's full `question` text. Claude's next message used the answers in every allowed run
(in the free-text run: "I will use green for the label."). As with a saved rule (section 6a), Claude Code wrote the
reply back on stdout as a `control_response` with the request's id; the chat ignores it. The log's tool result record
carries the same `toolUseResult` and a `permissionDecision`, and the transcript parser reads it as an ordinary tool
result.

**What the chat does with this (SA-114):** an AskUserQuestion request with at least one question that has text and a
labelled option shows a question card instead of the permission card: each question with its header, its options (with
their descriptions) as radio buttons, or check boxes for `multiSelect`, and an **Other** choice with a text box. Typing
there picks Other. **Send answers** is enabled once every question has an answer and sends the reply above: the labels
of the options picked, in their order on the card, then the Other text, joined with `", "`. **Skip** denies the request
with a message saying the user chose not to answer. A plain Allow is never sent for it, since Claude reads that as no
answer. The extension checks what the page sends against the card's own questions (an index that exists, one answer for
a single choice, Other text of at most 2,000 characters) and sends nothing otherwise. Stop, End chat and closing the
tab deny an open question card as they do any card, and Decline prompts declines it at once. A request whose input has
no question the card can show falls back to the ordinary permission card. What was picked and typed on an open card
survives the card being drawn again while the chat updates.

**Once answered (SA-227):** an answered card leaves the chat's pending part at the first log read that has its call's
tool result (a `tool_result` block naming its `tool_use_id`), not when the turn ends, so the text and the next card
Claude sends after it land below it, in order. Only a `type: "user"` record whose `message.content` holds that block
counts: a `data-flow-records` record names an MCP or SendMessage call by the same `tool_use_id` key before the call
has run, and the key order inside the block varies, so the chat parses each log line that names the id rather than
matching text (SA-230). A card still waiting stays, whatever the log has. The same goes for
permission and plan cards. The transcript then draws the logged AskUserQuestion call as the answered card: each
question with the answer from the result record's `toolUseResult.answers`, or, without that, from the
`"<question>"="<answer>"` pairs in the result text; an error result reads as not answered, with the text Claude got. A
logged call with no result yet is hidden while the chat's own card for it waits.

**Previews and notes (SA-231).** An option can carry a `preview` (a mockup or a snippet; single-select questions only).
When the user picks one, and when the user adds notes to an answer, Claude Code records them in the result record's
`toolUseResult.annotations`, keyed by question text like `answers`:

```json
"toolUseResult":{"questions":["…"],"answers":{"<question>":"<label>","<other question>":"(notes only)"},"annotations":{"<question>":{"preview":"<the picked option's preview>","notes":"<the user's notes>"},"<other question>":{"notes":"…"}}}
```

and in the text Claude gets, after the question's pair: `"<question>"="<label>" selected preview:\n<preview> notes:
<notes>`, or `"<question>"=(no option selected) notes: <notes>` for notes with no option picked (whose `answers` entry
is `(notes only)`). Notes make the text start `The user answered:` rather than `Your questions have been answered:`.
How this was checked: on 2026-12-03, 2 of the 56 AskUserQuestion results in one machine's logs had a non-empty
`annotations` (written by Claude Code 2.1.285 and 2.1.292), both with a `preview` only; none had notes. The `notes` field, the `(notes only)` answer and the
text above are from Claude Code 2.1.336's own output schema for the tool (`annotations`: "Optional per-question
annotations from the user (e.g., notes on preview selections)", with `preview` and `notes` strings, plus an
`unanswered` reason) and the function that builds the text Claude gets. Chat here's own question card has no previews
or notes; they come from questions answered in the terminal. The transcript shows the preview under the answer as
plain text in a fixed-width block (never as markup), and the notes below it; `(notes only)` is not shown as an answer.
Without a `toolUseResult` they are read from the text, which escapes nothing, so free "Other" text can hold either
marker. The reader looks for `selected preview:` only after a label whose option (in the call's input) has a preview,
and for `notes:` only in a text that starts `The user answered:`. Free text holding `" notes: ` in such a text is still
split there.

**Why a question went unanswered (SA-240).** Claude Code 2.1.336 adds, per question, `annotations[<question>].unanswered`:
`skipped` (the user skipped it), `replied_in_chat` (sent a chat message instead) or `dismissed` (closed the card). Its
schema says to treat any other value as absent, and that the field is missing for an answered question and whenever the
answering client did not report it (older clients and logs), when only the text in `answers` says how it ended. A
skipped question's answer is stored as `[No preference]`, a label Claude Code refuses on an option, and it also treats
answers starting `[User dismissed`, `[User did not answer this question` or `The user did not answer this question.` as
no answer. In the text Claude gets, a skipped question (by its reason or by `[No preference]`) has no pair at all; the
text ends ` The user skipped question 2, question 3; a skip is not a yes.`, numbered by place in the call. The other
two reasons are not shown to Claude, which reads whatever text the client put in `answers`. If no question has a pair,
the text is just `The user did not answer the questions.` Read from 2.1.336's output schema for the tool and the
function that builds the text, on 2026-12-04; no log on this machine had an `unanswered` reason or a `[No preference]`
answer yet. The transcript shows **Skipped**, **Answered in chat**, **Dismissed**, **No preference**, or **Not
answered** (for the other reserved texts) in place of the answer, muted and set apart from a picked option, and no
preview with it; notes are still shown. Without a `toolUseResult`, the questions named in the text's skip sentence read
as **Skipped**. A call whose only replies are such stand-ins ends **Not answered**.

**Sending a skip (SA-488).** Tested on 2026-12-21 against `2.1.354`, `haiku`, with the flags above, in one throwaway
session of two turns, deleted afterwards. Claude Code takes a skipped question in the `updatedInput` of an allow:

```json
"updatedInput":{"questions":["…as asked…"],"answers":{"<question 1>":"Red","<question 2>":"[No preference]","<question 3>":"Hall"},"annotations":{"<question 2>":{"unanswered":"skipped"}}}
```

The tool result (not an error) had pairs for questions 1 and 3 only and ended ` The user skipped question 2; a skip is
not a yes.`, and `tool_use_result` kept `answers` and `annotations` as sent. Claude's reply said the second question was
skipped. It began `The user answered:`, not `Your questions have been answered:`, although both answers were option
labels. Leaving question 2 out of `answers`, with the same annotation, gave the same text. Chat here sends both the
annotation and `[No preference]`, which is what Claude Code itself stores. A card with every question skipped is
declined, as **Skip** on a card with one question is, and as **Skip all** is in the stacked layout. The page marks a
skip outright, and the extension refuses picks where a question has neither an answer nor that mark.

**Typed text, another round, and an idle card (SA-252).** 2.1.336's `toolUseResult` can also carry `response` (text
the user typed for the whole card instead of picking), `followUp: true` (the user asked for another round of questions)
and `afkTimeoutMs` (the card resolved itself after that many idle milliseconds; absent whenever a person resolved it).
The text Claude gets checks them in that order, idle first:

| Ending | Text Claude gets |
|---|---|
| idle | `No response after 120s — the user may be away from keyboard. Proceed using your best judgment based on the context so far; you can re-ask this question later if it's still relevant.`, then, if anything was selected, `\n\nBefore going idle the user had selected: <pairs>.` (no skip sentence; typed text is dropped) |
| follow-up, with answers | `The user asked for more questions before you proceed. So far they answered: <pairs>.[<skip sentence>][ They also wrote: "<response>".] Call AskUserQuestion again with follow-up questions that build on these answers (do not repeat these); do not start the task yet.` |
| follow-up, no answers | `The user asked for more questions before answering.[ They also wrote: "<response>".] Call AskUserQuestion again now with further questions about this decision (do not repeat these); do not proceed with the task yet.` |
| typed text | `The user responded: <response>` (any `answers` are left out of the text) |

The seconds are `Math.round(afkTimeoutMs / 1000)`. Read from that build's output schema and result builder on
2026-12-04; no log on this machine had any of the three. The transcript shows typed text after the questions as a
**Typed reply** (the call counts as answered), a follow-up as **Asked for more questions** with the answers so far,
and an idle card as **No response after …** with whatever was selected by then. Without a `toolUseResult`, only a text
that opens one of these ways is cut to its pairs; any other text is read exactly as before. In these texts, notes are
not split out of an answer (nothing in them says there are any), and in a follow-up the typed text is taken from the
first ` They also wrote: "` after the last pair, so an answer holding that marker is misread there.

## 15. A new session: no `--resume`

Finding for SA-130, tested on 2026-11-29 against the same `2.1.332`, the native `claude.exe` on Windows 11, `haiku`,
with the chat's own flags minus `--resume` (`--replay-user-messages --permission-prompt-tool stdio --permission-mode
default`) plus `--setting-sources project --strict-mcp-config`, in two fresh throwaway folders. Both sessions and their
project folders were deleted afterwards.

**Before the first user line, nothing happens.** In 6 s of waiting the process wrote nothing to stdout (no `init`; it
comes with the first turn, section 2) and nothing to disk: no project folder under `~/.claude/projects/`, no `.jsonl`.
Closing stdin then made it exit with code 0 in about 0.35 s, and still no project folder or file existed.

**The first user line creates the session.** About 80 ms after it was written, `<project-dir>/<session-id>.jsonl`
existed (its first records were bookkeeping: `session-owner`, then `derived-from`), and about 10 ms after that
`system`/`init` came with the new `session_id`. The file name is that id, the folder is derived from the process's
working directory as for a resumed session (section 3), and every record's `sessionId` is the same id. A `memory/`
subfolder was also created in the project folder. From there on the stream is the same as a resumed turn's: `init`,
`system`/`status`, the replay of the user line, `assistant`, `rate_limit_event`, `result`.

```json
{"type":"system","subtype":"init","session_id":"<new-session-id>","model":"claude-haiku-…","permissionMode":"default","…":"…"}
```

The `derived-from` record named the parent Claude Code session (`"via":"subprocess"`) because the trial ran from inside
one; it is a bookkeeping record the parser skips either way (section 3).

So the session id is known only from the first `init` (or any later event), after the first send. There is nothing to
wait for before it, and the log is already on disk when it comes.

### What the chat does with this (SA-130)

1. **New Session, Chat Here (Claude Code)** (`claudeSessions.newChatSession`, in the sidebar's title bar and the command
   palette) opens a transcript tab for a folder: the workspace's when it has one, picked when it has several, chosen in
   a dialog when none is open. The tab holds a stand-in session (`draftSession`, id `new-…`, no log) and starts nothing.
   Closing it before the first message leaves no process and no file.
2. **The first message** starts `chatArgs(undefined, mode)`: the same flags as Chat here with `--resume` left out, the
   permission mode the picker shows included, so it applies from the first turn. So are the model and the effort
   picked in the tab (`--model`, section 16; `--effort`, section 16a).
3. **The first `init` that names a session** gives the chat its id (`ChatOptions.onSessionId`, called once). Every later
   process of that chat, after a permission-mode change or End chat, resumes that id; it never starts a second session.
   An id a shell could act on (`unsafeClaudeSessionId`) is not taken. A resumed chat is never told an id, so a `/clear`
   that reached its process another way (section 13) does not move the tab.
4. **The tab takes the session** once the model has read its log (it reloads at once, and tries again on every change):
   the tab is re-keyed under the session and drawn from its log from then on, as any session's tab, titled by its first
   prompt. The page carries over what was typed in its box (`data-adopted-from`). The sidebar lists the session from the
   same reload, with no refresh.
5. **Until then the tab has nothing else to offer:** no top-bar actions, Chat here as the message box's only target, and
   no Remote Control button. `/rc` typed there stays in the box with a note, since a process started for Remote Control
   alone would have no session to name. `/clear` stays too, with a note that the session is new already.
6. **Copilot CLI** is not offered: the command says Claude Code. **New Claude Code Session…** (a terminal, with a model,
   effort and agent) is unchanged.

## 15a. A new session's name: `--name`

Finding for SA-353, tested on 2026-12-08 against `2.1.339`, `haiku`, in a throwaway folder whose session log was
deleted afterwards.

**`--name` is honoured in print mode.** `claude -p --input-format stream-json --output-format stream-json --verbose
--model haiku --name "Continued: Probe title" --max-turns 1`, with one stream-json user line on stdin, wrote the name
as the log's very first records:

```json
{"type":"custom-title","customTitle":"Continued: Probe title","sessionId":"<new-session-id>"}
{"type":"agent-name","agentName":"Continued: Probe title","sessionId":"<new-session-id>"}
```

The same pair was written three more times during the turn (four pairs in all). Nothing about the name appeared on
stdout.

**A later `--resume` without `--name` keeps it.** `claude -p --resume <id> …` with no `--name`, as every later process
of a chat runs, wrote no new `custom-title` or `agent-name`, so the log's last `custom-title` was still the name.

### What the chat does with this (SA-353)

**Continue in New Session → Chat here** passes `--name "Continued: <title>"` to the new session's first process only
(`chatArgs`'s `name`, like `--agent`), the same name the terminal path gives with `claudeNewSessionArgs`. A title that
already starts with "Continued: " keeps one prefix. The draft tab is titled with that name from the moment it opens,
and after adopt the title comes from the log's `custom-title`, so it stays the same. **New Session, Chat Here** passes
no name. Rename (`writeCustomTitle`) is no substitute while the chat is live: a running Claude Code writes its own name
back.

## 16. The model: `--model`, `init`, and the `set_model` control request

Finding for SA-119, tested on 2026-11-29 against the same `2.1.332`, the native `claude.exe` on Windows 11, with the
chat's own flags (`--replay-user-messages --permission-prompt-tool stdio --permission-mode default`) plus
`--setting-sources project --strict-mcp-config`, in a fresh throwaway folder: one process started with `--model haiku`,
then two `--resume`d ones. The session and its project folder were deleted afterwards. Model names below are as this
account saw them.

**How it is reported.** `--model` takes an alias (`opus`, `sonnet`, `haiku`, `fable`) or a full name, and every turn's
`init` reports the full name the process runs on (`"model":"claude-haiku-5-5"` for `--model haiku`), as does each
`assistant` event's `message.model`. Nothing reports it before the first turn: `init` comes only with a turn (section 2).

**It can change mid-process, with no restart.** The CLI takes a control request:

```json
{"type":"control_request","request_id":"model-1","request":{"subtype":"set_model","model":"sonnet"}}
```

```json
{"type":"control_response","response":{"subtype":"success","request_id":"model-1","response":{"model":"claude-sonnet-5-5"}}}
```

- The reply names the full name the alias resolved to. It came at once, between turns, with no API call.
- **The next turn runs on it:** its `init` and its `assistant` events said `claude-sonnet-5-5`, in the same process, and
  `model_usage_since_last_result` was keyed by it.
- **Before the first turn works too:** sent to a `--resume`d process before any user line, the reply came and the first
  `init` then reported the new model.
- **An unknown model is refused**, and the process stays on its model:

  ```json
  {"type":"control_response","response":{"subtype":"error","request_id":"model-3","error":"Model 'no-such-model' not found","error_code":"not_found","model":"claude-sonnet-5-5"}}
  ```

- **No `model`** (`{"subtype":"set_model"}`) switches to the account's default (`claude-opus-5-5` here) and logs it as
  `/model default`.
- A successful switch also comes back on stdout as a `user` event with no `isReplay` and the text
  `<local-command-stdout>Set model to \`sonnet (claude-sonnet-5-5)\`</local-command-stdout>`. The chat skips it as any
  user event that is neither a replay nor a tool result.

**What the log gets.** As for `/model` typed in the terminal: an `isMeta` caveat record, a command record
(`<command-name>/model</command-name>` … `<command-args>sonnet</command-args>`) and its `<local-command-stdout>`.
The transcript shows the command as the prompt `/model sonnet`, the caveat and the stdout are noise (as for any local
command), and the next turn's `attachment` record of type `model` names the new model. No settings file was written.

**On resume.** A `--resume`d process with no `--model`, after the switch above, came up on the session's last model
(`haiku`), not the default. That was with `--setting-sources project`; with the user's settings loaded, a `model` set
there may win instead, which was not tried. So the chat never relies on it: a model the user picked goes on every
process it starts as `--model`.

**Not tried:** `set_model` sent halfway through a turn, so the chat never sends one then.

### What the chat does with this (SA-119)

1. **A model picker** sits next to the permission-mode picker in the chat bar of a Claude Code session (not Copilot
   CLI). It offers the four aliases, as **New Claude Code Session…** does, plus the model the session runs on when that
   is a full name: before a chat, the session's from its log; once a chat runs, what its last `init` or `set_model`
   reply reported. Until something is picked it shows that model. A new session's tab, with no model known yet, shows a
   **Default** entry that cannot be picked back. The tooltip names the full name the process last reported. When
   Claude Code's settings name a model (section 7, SA-86), that entry shows it as "(Claude Code default)" in place of
   the log's model, since a process with no `--model` starts on it.
2. **Picking a model** passes it as `--model` to every process the tab starts (`chatArgs`), so a new session's tab
   applies it from the first turn (section 15), and a process restarted for a permission-mode change or after End chat
   keeps it. A running process is switched with `set_model`: at once between turns, or once the running turn's
   `result` is in (before the next queued message is written), never halfway through a turn. Nothing restarts.
3. **A refusal** puts the pick back to what it was and says why in the chat ("Claude Code did not switch to …"), and
   the tab's next chat does not start on the refused model.
4. A model is checked before it goes on a command line (`isChatModel`: letters, digits and `._:[]-`, not starting
   with `-`, at most 100 characters), though the chat runs with no shell.
5. **Keep-warm is unchanged:** its one-shot ping runs with no `--model` and stops if `init` reports another model than
   the log's (keep-alive doc), so a model picked in a chat never reaches it.

## 16a. The effort: `--effort` and the `apply_flag_settings` control request

Finding for SA-164, tested on 2026-11-30 against `2.1.333`, the native `claude.exe` on Windows 11, `--model sonnet`,
with the chat's own flags (`--replay-user-messages --permission-prompt-tool stdio --permission-mode default`) plus
`--setting-sources project --strict-mcp-config`, in fresh throwaway folders: one process started with `--effort low`
and three turns, then two `--resume`d processes, and a second session of two turns with every stdout event and log
record listed. Both sessions and their project folders were deleted afterwards.

**How it is reported.** Nothing on stdout names the level: the `assistant` events and `result` do not mention effort,
and `init` gives no level (the CLI's schema describes only an internal `per_turn_effort_active` flag there). The log
does: each `assistant` record carries a top-level `"effort"` (`"effort":"low"`), which is where the transcript's model
chip and `usage.effort` read it from.

**There is no `set_effort` request.** The binary has no control request subtype with "effort" in its name. The effort
is a setting (`effortLevel`), and the SDK's `apply_flag_settings` request merges settings into the session-scoped flag
layer, so that is what changes it mid-process:

```json
{"type":"control_request","request_id":"effort-1","request":{"subtype":"apply_flag_settings","settings":{"effortLevel":"high"}}}
```

```json
{"type":"control_response","response":{"subtype":"success","request_id":"effort-1"}}
```

- The reply came at once, between turns, with no API call and nothing else on stdout (no `user` echo, unlike
  `set_model`). It names nothing.
- **The next turn runs at it:** its `assistant` record logged `"effort":"high"` in the same process, after
  `"effort":"low"` for the turn before. Nothing restarted.
- **`"effortLevel":null`** clears the flag layer, but the next turn runs at **the model's own default, not the level
  the settings give** (SA-242). This run had no settings effort, so it logged `medium` and could not tell the two apart.
  A 2.1.336 run could: in a folder whose `.claude/settings.json` set `effortLevel` `low` (`--setting-sources project`,
  `CLAUDE_CODE_EFFORT_LEVEL` unset), each step read back with the `get_settings` control request, whose
  `applied.effort` comes from the same resolver a turn uses. A fresh process with no `--effort` was at `low`; after
  `{"effortLevel":"high"}`, `high`; after `{"effortLevel":null}`, **`medium`**, not `low`. The bundled code agrees: null
  sets the session's effort to a "default" kind that the resolver does not look up in the settings, unlike the
  "inherit" kind a process starts with when given no `--effort`, so it falls through to the model's own default.
- **No request puts a process back on its settings' level.** `{"effortLevel":"auto"}` and `{"effortLevel":"default"}`
  both got an empty success and changed nothing (still `high`). Only a process started with no `--effort` follows the
  settings, so that is how the chat's Default gets there (below).
- **An unknown level is not refused:** `"effortLevel":"bogus"` got the same empty success. The chat only ever sends one
  of the levels its picker offers, so this does not matter to it.
- The switch writes nothing to the log by itself: between the two turns' records there was no command record, caveat
  or `<local-command-stdout>`, unlike `set_model`. The transcript shows no trace of it beyond the next reply's level.

**On resume.** A `--resume`d process with no `--effort` ran at the default (`medium`), whatever the earlier process
ran at; one started with `--resume … --effort medium` ran at `medium`. So the level is per process, and a picked one has
to go on every process the chat starts.

**Not tried:** `apply_flag_settings` sent halfway through a turn, so the chat never sends one then; and how an older CLI
without the request answers it.

**Managed settings and a picked level (SA-412): the pick wins, up to `maxEffortLevel`.** Tested on 2026-12-21 against
`2.1.354` (the native binary the npm package installs) on throwaway GitHub-hosted `windows-latest` and `ubuntu-latest`
runners, where the real managed file can be written: `C:\Program Files\ClaudeCode\managed-settings.json` and
`/etc/claude-code/managed-settings.json`. Each case was a new process with an empty `CLAUDE_CONFIG_DIR` and
`--model claude-opus-4-6`, with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` set, read back with `get_settings` (16b).
No login was used and no user line was sent, so no turn ran. Both systems gave the same `applied.effort`:

| Managed file | Nothing picked | Picked `high` | Picked `medium` |
|---|---|---|---|
| none | `high`, the model's own | not run | not run |
| `effortLevel: low` | `low` | `high` | `medium` |
| `modelSettings.claude-opus-4-6.effortLevel: low` | `low` | `high` | `medium` |
| `effortLevel: low`, `maxEffortLevel: medium` | `low` | `medium`, the cap | not run |

"Picked" was run three ways, each on its own, with the same result: `--effort X` at launch,
`apply_flag_settings {"effortLevel": X}` in a running process, and `CLAUDE_CODE_EFFORT_LEVEL=X`. So a managed
`effortLevel` is only the level a session starts at, and `maxEffortLevel` is what limits a pick. Claude Code's
documentation (<https://code.claude.com/docs/en/managed-settings>, "What a developer can change") says the same of
`--effort`, `/effort` and the variable, and so did a read-only search of 2.1.336's bundled code: a pick sets the
session's effort to a fixed level, which is returned before the table built from the settings layers is looked at.

Not covered: the `effort` a real turn logs under a managed file (`applied` comes from the resolver a turn uses), a newer
model than Opus 4.6, and managed settings from the registry, a plist or the server.

**The chip follows this (SA-475).** With a managed effort for the chat's model and nothing picked, the chip shows that
level marked **(managed settings)**, and its tooltip says a level picked there overrides it (`managedEffort` in
`src/claudeSettings.ts`). Every level up to the cap can be picked; the chip then shows the pick, which is what the chat
is given. The level the session last ran at is not carried over a managed one (`lastUsedEffort` in `src/lastUsed.ts`):
only a level picked in the tab overrides it. From SA-236 until SA-475 the chip locked on the managed level.

**A level given at launch outlives a model change (SA-478).** Tested on 2026-12-22 against `2.1.354` on Windows, with an
empty config folder, no login and no turn, read back with `get_settings` (16b). A project `modelSettings` entry put
`claude-opus-5-6` at `low` (`--setting-sources project`), and the process was switched with `set_model`:

| Started with | `applied.effort` on Haiku 5.5 | After `set_model claude-opus-5-6` |
|---|---|---|
| `--model claude-haiku-5-5 --effort high` | `high` | `high` |
| `--model claude-haiku-5-5` | `medium`, the model's own | `low`, the new model's |

So while a chat runs with nothing picked, the chip shows the level its process was given, or Default when it was given
none (`seedEffort` in `src/transcriptPanel.ts`), whatever the new model's settings or a later managed-settings report
say. Not tried: the same with a managed file in place of the project's settings.

**`maxEffortLevel` (SA-241), from a read-only search of 2.1.336's bundled code.** The setting's own description says
any level above it (an `/effort` or `/model` pick, `--effort`, `CLAUDE_CODE_EFFORT_LEVEL`, a model default) is clamped
to it, and the code agrees: the function that resolves a requested level returns the cap whenever the level is above it,
and a launch with a higher `--effort` warns "Effort 'X' exceeds the cap for <model> set by your settings or
organization; using 'Y'." The cap for a model is worked out over every settings layer Claude Code reads (user, project,
local, flag, managed and its policy tiers): in each layer, the lowest `modelSettings.<key>.maxEffortLevel` whose key
names the model replaces that layer's top-level `maxEffortLevel`; a layer whose value is `max` caps nothing (so a
per-model `max` exempts the model from that layer's top-level cap); across layers the lowest wins. Valid values are
`low`, `medium`, `high`, `xhigh`, `max`, written exactly; any other is dropped by the settings schema. On the first-party
API and a gateway, that result is combined, taking the lower, with an organization's per-model cap, which Claude Code
caches in `~/.claude.json` under `modelAccessCache` (`{ apiName, entitled, maxEffortLevel }`). Checked against a running
CLI only for a top-level cap in one file: the user's (16b) and a managed one (the SA-412 table above).

**The organization's cap (SA-255), from a read-only string search of 2.1.336's bundled code.** The function that works
out a model's cap takes the settings layers' result above, then, only when the provider is `firstParty` or `gateway`,
finds the first `modelAccessCache` entry whose `apiName` names the model (both lower-cased, `[1m]` dropped and resolved
as an alias would be), and uses its `maxEffortLevel` if it is a level. The lower of the two wins, the organization's on a
tie, and a result of `max` caps nothing. The entries it reads are those with a string `apiName` and a boolean
`entitled`, whatever `entitled` says. The provider is `firstParty` unless one of `CLAUDE_CODE_USE_BEDROCK`,
`_FOUNDRY`, `_ANTHROPIC_AWS`, `_ANTHROPIC_GOOGLE_CLOUD`, `_MANTLE` or `_VERTEX` is set to a true value (1, true, yes,
on), and a settings file's `env` block counts, since Claude Code applies it over its environment; a signed-in enterprise
gateway reports `gateway` even then, which the extension cannot see and treats as the provider the switch names. The
reader of the cache also returns nothing in some sign-in state (a check this search did not pin down), which the state
file does not record, so the extension cannot follow it.

`effortCap` in `src/claudeSettings.ts` follows this. The rule from SA-235 that `claudeDefaults` reads the state file only
when the user's top-level `effortLevel` counts still holds for `claudeDefaults`; it now only names the file
(`orgCapFile`), on the first-party API. `effortCap` reads it, read-only, once a model is known, through `orgEffortCaps`,
which keeps the last parse and reads again only when the file's size or time changes (the file can be large, and the
chat bar asks on every state change). A missing or malformed file gives no cap. Not checked against a running CLI with
an organization that sets a cap.

**The user's own top-level `effortLevel` counts for older models only (SA-235).** From a read of 2.1.336's bundled code
(no turn run, the user's settings not touched): Claude Code builds its effort table from every settings layer, but keeps
the top-level `effortLevel` of the user's `~/.claude/settings.json` apart as a legacy value. A model with no
`modelSettings` entry gets, in order, a top-level `effortLevel` from a managed, local or project file; else the user's
legacy value, but only for a model on a fixed list of older ones (`LEGACY_EFFORT_MODELS` in `src/claudeSettings.ts`:
Claude 3.x, Haiku 4.5, Sonnet 4.x and 5, Opus 4.x and 5, Fable 5 and 5.1, Mythos 5 and 5.1) or a name it cannot read as
a Claude model; else the model's own `default_effort` from its catalog. The model name is matched once a provider
prefix, a date or version suffix, `[1m]` and a dotted version are dropped (`claudeModelBase`); a name with no minor version reads as minor 0, so
`claude-sonnet-4-20250514` is `claude-sonnet-4-0` and `claude-opus-4@20250514` is `claude-opus-4-0`. On an install whose
`~/.claude.json` has no `firstStartVersion` (first started before Claude Code recorded one), Opus 4.7, Opus 4.8 and
Fable 5 are also "launch-pinned" and never get the legacy value, each until its `unpin…LaunchEffort` flag is set there;
`claudeDefaults` reads that file only when the user's top-level value is the one that counts. The effort chip shows no
level (plain Default) for a model that gets its catalog default, since the catalog is not read here. Not mirrored: a
Fable model named by `ANTHROPIC_DEFAULT_FABLE_MODEL` that Claude Code also pins, and the substring matching it falls
back on for a Claude-like name with an unknown suffix (the chip claims no level for those).

**How a `modelSettings` key is matched (SA-237).** From a read-only search of 2.1.336's bundled code (no settings
written, no turn run): Claude Code turns each key, and the running model's name, into one canonical name before it
compares them. A key that is an alias once lower-cased (`opus`, `Sonnet[1m]`) is first resolved to the model the alias
stands for on that install: its `ANTHROPIC_DEFAULT_<FAMILY>_MODEL` variable, else the model catalog it was served, else
a built-in default. The name is then lower-cased, a dotted version is dashed, it is matched to a catalog name, and a
`[1m]` suffix is dropped. So keys match in any case. Within one file, a key written exactly as the canonical name wins
over one that only resolves to it (`Claude-Opus-5-5` does not count as exact); among those, the first written.

The alias target depends on the catalog and the provider, so the extension's copy (`ALIAS_MODELS`) can fall behind.
The effort chip uses it only before the chat reports its model. Once it has, an alias key also counts for the reported
model when the chat was started on (or switched to) that alias, since Claude Code resolved it so, and for a reported
model of the alias's family no older than the table's entry, unless the alias's variable is set (`aliasKeyMatches`).
The second rule is a guess: it assumes an alias only moves on to newer models, so an older Opus picked by its full name
does not get an `opus` entry.

**What each alias stands for (SA-483).** Checked on 2026-12-22 on Windows 11, by asking each version for `get_settings`
(section 16b) with `--model <alias>`, in an empty folder with a throwaway `CLAUDE_CONFIG_DIR` and no login. No turn ran.

| Claude Code | `opus`, `best` | `sonnet`, `opusplan` | `haiku` | `fable` |
|---|---|---|---|---|
| 2.1.341, 2.1.347 | `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` | `claude-fable-5-2` |
| 2.1.354 | `claude-opus-5-6` | `claude-sonnet-5-6` | `claude-haiku-5-5` | `claude-fable-5-2` |

2.1.354 gave the same for `opus`, `sonnet`, `haiku` and `fable` with a signed-in account's config folder. Its changelog
has the move under 2.1.354, and says that on an Enterprise plan the 5.6 models are off until an admin turns them on, and
that some Bedrock regions stay on older ones; neither was tried. To check another version, from an empty folder
(`applied.model` in the reply is the answer):

```bash
echo '{"type":"control_request","request_id":"p","request":{"subtype":"get_settings"}}' |
  CLAUDE_CONFIG_DIR=<empty folder> claude -p --input-format stream-json --output-format stream-json --verbose \
    --no-session-persistence --strict-mcp-config --setting-sources user --model opus
```

The level follows the resolved model. With only `modelSettings.<key>.effortLevel: low` in the user's file:

| Key | `--model` | 2.1.347 | 2.1.354 |
|---|---|---|---|
| `claude-opus-5-5` | `opus` | `low` | `medium`, Opus 5.6's own |
| `opus` | `opus` | `low` | `low` |
| `opus` | `claude-opus-5-5` | `low` | `medium`, the model's own |
| `opus` | `claude-opus-5-6` | `high` (a model it does not know) | `low` |

`ALIAS_MODELS` has the 2.1.354 row, whichever version is installed. **The limit:** where Claude Code still resolves
`opus` or `sonnet` to a 5.5 model, a chat on the alias is taken as 5.6 until it reports its model. Until then, a
per-model effort or cap (a managed one or an organization's cap included) for the 5.5 full name is missed, and one for
the 5.6 full name is shown. When no settings file gives a level, the defaults probe asks that Claude Code about the
alias, and its answer is right. Once a chat started on, or switched to, the alias reports the 5.5 model, both an alias
entry and a 5.5 one count. A chat started with no `--model` reports the 5.5 model with no alias, so an alias entry is
still missed for it. Setting `ANTHROPIC_DEFAULT_OPUS_MODEL` or `ANTHROPIC_DEFAULT_SONNET_MODEL` in the environment
avoids this.

**The limit also covers the model a reopened session starts on.** `lastUsedModel` (`src/lastUsed.ts`) passes no
`--model` when the session's last model is the one the default stands for, and it reads an alias from the same table. So
when Claude Code still resolves the alias to a 5.5 model, the default is `opus` (or `opus[1m]`) and the session was
last on `claude-opus-5-6` with a prompt above 200K tokens, the chat gets no `--model` and starts on
`claude-opus-5-5`. With the 5.5 table it got `claude-opus-5-6[1m]`. `sonnet` and `claude-sonnet-5-6` do the same. A
session that never went above 200K starts on the default with either table. The way out is to give the full name, such as
`claude-opus-5-6[1m]`, as `model` in Claude Code's settings: 2.1.347 then reports that model in `get_settings`, and the
same for Sonnet. The chat's own model list does not help before the chat starts: it has the aliases, not the session's
full name. The two environment variables avoid this too.

**A session last on a 5.5 model stays on it.** With `opus` as the default, a session last on `claude-opus-5-5` with a
prompt above 200K tokens is no longer on the model the table has for the alias, so the chat passes
`--model claude-opus-5-5[1m]`. With the 5.5 table it passed none, and 2.1.354 started it on Opus 5.6. `sonnet` and
`claude-sonnet-5-5` do the same. Where the alias is still a 5.5 model, the model is the same either way.

### What the chat does with this (SA-164)

1. **An effort picker** sits next to the model picker in the chat bar of a Claude Code session (not Copilot CLI), in a
   new session's tab too. It offers **Default** and the levels **New Claude Code Session…** offers (`EFFORTS`, one list
   for both). It shows Default until a level is picked, since a process started with no `--effort` runs at Claude
   Code's own level. The level the session's last request ran at (`usage.effort`, from the log) is marked
   "(last used)".
2. **Picking a level** passes it as `--effort` to every process the tab starts (`chatArgs`): a new session's first,
   and every `--resume` after a permission-mode change or End chat. A running process is set with
   `apply_flag_settings`: at once between turns, or once the running turn's `result` is in (before the next queued
   message is written), never halfway through a turn.
2a. **Default** passes no `--effort` and sends no request, since `null` would leave the process at the model's own
   default rather than its settings' level (SA-242). A process that was given a level (started with `--effort`, or sent
   one) is closed between turns instead, at once when idle or once the running turn's `result` is in, and the next
   message resumes the session in a process with no `--effort`. That restart shares the refusal's flag (item 3), so no
   permission mode can cancel it. A process never given a level is already at its settings' level and is left alone,
   including when the level picked during a turn has not been sent yet: that pending level is dropped.
3. **A refusal** (an older CLI that does not know the request) restarts the process between turns instead, with
   `--resume` and the new `--effort`, as a permission-mode change does. A refusal that comes during a turn restarts it
   once that turn's `result` is in. That restart has its own flag, so a permission mode Claude Code switches to in the
   same turn (a plan approved, say) cannot cancel it, as it can cancel a restart for a mode the user picked (SA-177).
   **No reply** within 10 s (`EFFORT_REPLY_WAIT_MS`) counts as a refusal too. How a CLI older than the request answers
   it was not tried: it may answer with an error, as the chat expects for `get_usage` (section 11), or stay silent, and
   the wait covers the second case. It is long enough for a process that is still starting up. A reply that comes after
   it is only logged, and the restart goes ahead.
4. **The pick belongs to the tab,** as the model's does: a preview tab that switches to another session drops it, and a
   pinned tab keeps it. Keep-warm's ping passes no `--effort`.

## 16b. What Claude Code applies with no settings file deciding: `get_settings` `applied` (SA-266)

Finding for SA-266, tested on 2026-12-04 against `2.1.337`, the native `claude.exe` on Windows 11, with throwaway
`CLAUDE_CONFIG_DIR` folders holding only the settings named below, and new empty temp folders as the working folder.
No login was used, no user line was sent, so no turn ran and no model was asked.

**The question.** A model with no `effortLevel` for it in any settings file starts at its own default level (SA-235:
the user file's top-level `effortLevel` counts only for older models), and a chat started with no `--model` and no
`model` setting starts on the account's default model. Neither is in a file the extension can read: `~/.claude.json`'s
caches hold no per-model default level, `init` names no level (16a), and the log's `effort` only exists after a turn.
Copying Claude Code's model catalog would go stale whenever Anthropic changes a default.

**The source.** `get_settings` answers before any user line, with no `initialize` needed:

```json
{"type":"control_request","request_id":"defaults-probe-1","request":{"subtype":"get_settings"}}
```

Its reply's `response` has `effective` (the merged settings), `sources` (each layer's settings), `served_settings_state`
and `applied`. `applied.model` and `applied.effort` come from the resolver a turn uses, the same one 16a reads back
(`test/fixtures/claude-stream/get-settings.jsonl` has the shape). Read with `--setting-sources user` and
`--settings {"disableAllHooks":true}` in an empty folder, one process each:

| User settings | `--model` | `applied` |
|---|---|---|
| `effortLevel: low` | `claude-haiku-5-5`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2` | each at `medium`: the model's own |
| `effortLevel: low` | `claude-sonnet-4-6`, `claude-sonnet-5`, `claude-fable-5-1`, `claude-opus-4-6` | `low`: the legacy rule |
| none | `claude-opus-4-6` | `high`, its own default |
| none | none | `claude-opus-5-5` at `medium` (the account's default; here no login) |
| `effortLevel: low`, `modelSettings.claude-haiku-5-5` with only `autoCompactWindow` | `claude-haiku-5-5` | `medium`: an entry with no level falls through to the model's own |
| `env.ANTHROPIC_DEFAULT_HAIKU_MODEL: claude-haiku-4-5` | `haiku` | `claude-haiku-4-5`, effort `null`: a model with no level |
| `maxEffortLevel: low` | a current model | `low`: the reply is already capped |
| `effortLevel: low` | `claude-bogus-9` (no such model) | `high`, Claude Code's guess for an unknown model |

With `--setting-sources project` instead, the user file is not read at all, so the `env` block's
`ANTHROPIC_DEFAULT_HAIKU_MODEL` did not apply (`haiku` gave `claude-haiku-5-5`). The probe reads the user's own settings
for that reason: a provider switch or a model variable set there applies to the chat too. It reads no project or local
settings, so a project's `env` block that changes what an alias resolves to (`ANTHROPIC_DEFAULT_<FAMILY>_MODEL`) is not
in its answer, and the level it names for that alias can be another model's default. A user `apiKeyHelper` runs on each
probe, as it does for any `claude` start.

**No sign-in command is started (SA-842).** The probe's `--settings` are the usage check's (section 11): no hook, and no
command that signs in to a cloud provider or supplies its credentials or headers. Tried with `2.1.357` and `2.1.358`: the
same model and effort were named on Vertex, and on Bedrock with no service to reach. With Bedrock credentials, Claude
Code asks Bedrock at each start which models the account has, with a short request to about ten of them. So when the only
credentials come from `awsCredentialExport` and the account lacks the newest model, the chip can name that newest model,
and its level, until the chat's first message; the chat itself starts on the right one. The managed settings are reported
as their own source, so the probe's settings do not change them.

**Nothing is left behind.** `--no-session-persistence` wrote no session log and no folder under `projects/`, and the
state file got no `projects` entry for the temp folder. A start still writes the state file and its backup (every start
does), and a `sessions/<pid>.json` entry while the process runs, removed when it exits. A probe took 0.5 to 5 seconds.

**How the extension uses it** (`src/defaultsProbe.ts`, `ownDefaults` in `src/claudeSettings.ts`):

1. The settings files decide first, as before: `CLAUDE_CODE_EFFORT_LEVEL`, managed, per-model and alias keys, project
   and local top-level levels, the legacy rule, and `maxEffortLevel` and organization caps. The probe is asked for the
   gap they leave: the effort chip's model when no file sets a level for it. The probe with no `--model` is always
   asked (SA-192): it names the model a chat with no `--model` starts on, and its `sources` give the managed settings
   Claude Code applies (section 7, "Where managed settings come from").
2. One short process per model at a time, started through the same launch and spawn helpers as Check now and the `/`
   menu's probe (`usageCheckLaunch`, `spawnCheck`), in a new `sessionsai-defaults-` folder under the temp folder that is
   removed once the process has exited, and tried once more 2 seconds later if it could not be. A later probe removes
   empty ones over 10 minutes old, as the usage check does with its own. Its args: `-p
   --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config
   --setting-sources user --settings <SHORT_CHECK_SETTINGS>`, plus `--model <m>` when there is a model. It sends
   `get_settings`, closes stdin once answered, and is killed 3 seconds later if it has not exited, or after 20 seconds
   with no answer. When the reply's `effective` settings have an `apiKeyHelper`, or the reply doesn't say, stdin stays
   open until `initialize` says that the helper has finished, for 5 seconds at most, and then the process is killed with
   everything it started, as for the usage check (section 11). On Bedrock, on Vertex and with a key from the environment
   that is always the case when a helper is set. The chips have their answer before that. A failing helper's own words are
   kept out of the output channel.
3. An answer is kept per window for 30 minutes, and asked again at once when the executable, the user's settings file
   or a managed file changes (size or time; a drop-in added or removed too). A failure is not retried for 10 minutes under the same stamp. The chat never waits for a
   probe: it starts and sends as before, and the chips are drawn again when an answer comes.
4. An older CLI with no `applied` block, a refusal, or no answer is a failure: the chips say whose default it is
   ("Default (Opus 5.5's own default)", "Default (your account's default)") without naming a level or model.

**Not tried:** managed settings from an admin source other than the managed file (16a has that run), a
logged-in account's default model, and a provider other than Anthropic's API.

## 17. Hook events and the to-do list

Finding for SA-121, tested on 2026-11-29 against the same `2.1.332`, the native `claude.exe` on Windows 11, `haiku`,
with the chat's own flags plus `--include-hook-events`, `--setting-sources project` and `--strict-mcp-config`, in a
throwaway folder whose `.claude/settings.json` set four command hooks: a `UserPromptSubmit` hook that printed a line, a
`PreToolUse` hook on `Bash` that wrote a reason to stderr and exited with code 2, a `PostToolUse` hook on `TodoWrite`,
and a `Stop` hook that printed a line. Four throwaway sessions; their logs, project folder and task folder were deleted afterwards.

### Hook events

`--include-hook-events` (stream-json output only) adds two `system` events per hook run. Without it, none are sent.

```json
{"type":"system","subtype":"hook_started","hook_id":"<uuid>","hook_name":"PreToolUse:Bash","hook_event":"PreToolUse","uuid":"<uuid>","session_id":"<session-id>"}
{"type":"system","subtype":"hook_response","hook_id":"<uuid>","hook_name":"PreToolUse:Bash","hook_event":"PreToolUse","output":"Shell commands are blocked in this folder","stdout":"","stderr":"Shell commands are blocked in this folder","exit_code":2,"outcome":"error","uuid":"<uuid>","session_id":"<session-id>"}
```

- `hook_name` is the event, with the matcher after a colon for a tool event (`PreToolUse:Bash`); `hook_event` is the
  event alone. `hook_id` ties the response to its start.
- `output` is the hook's output as Claude Code took it (stdout, or stderr when that is all there was), with `stdout`
  and `stderr` beside it, and `exit_code`. `outcome` was `success` for exit code 0 and `error` for exit code 2.
- **Where they come:** the `UserPromptSubmit` pair before the turn's `init`; the `PreToolUse` pair right after the
  `assistant` event with the `tool_use`, before its tool result; the `Stop` pair after the last `assistant` event and
  before the `result`. The `PostToolUse` hook (on `TodoWrite`) never ran in a run with hook events on, so its pair
  was not seen.
- **A blocking `PreToolUse` hook** (exit code 2) gives the tool result as an error whose text names the hook and quotes
  its stderr (`PreToolUse:Bash hook error: [<command>]: <stderr>`), and `tool_result_meta` says why:
  `"permission_decision":{"decision":"reject","source":"hook","reason_type":"hook"}`, with
  `"non_execution_kind":"permission-rule"`. The `result` lists it in `permission_denials`. Claude read the reason and
  said in its reply that a hook had blocked the command.
- Nothing about hooks goes to the session's log beyond the error tool result, so the log alone cannot say a hook ran.
  (2.1.333 adds a field to that result's record; see the next part. SessionStart hooks are logged in 2.1.340; see
  "SessionStart hooks" below.)

#### A hook that refuses in JSON (SA-141)

Tested on 2026-12-01 against `2.1.333`, the native `claude.exe` on Windows 11, `haiku`, with `-p`, stream-json output,
`--include-hook-events`, `--setting-sources project`, `--strict-mcp-config` and `--allowedTools Bash`, in a throwaway
folder whose one `PreToolUse` hook on `Bash` exited with code 0 after printing JSON on stdout. Three throwaway
sessions, one each for `hookSpecificOutput.permissionDecision: "deny"` (with a `permissionDecisionReason`), the older
`decision: "block"` (with a `reason`), and exit code 2 for comparison; their logs and folders were deleted afterwards.

- **The hook event** is a `hook_response` with `exit_code` 0 and `outcome` `"success"`; the JSON is the `stdout` (and
  the `output`), and `stderr` is empty, which is what `hookRun` reads a JSON block or deny from. `--allowedTools Bash`
  does not override it: the hook runs first.
- **The tool result** is the same error as for exit code 2, with the reason from the JSON where exit code 2 has
  `[<command>]: <stderr>`, and no `[<command>]` part:

  ```json
  {"type":"tool_result","content":"PreToolUse:Bash hook error: <permissionDecisionReason>","is_error":true,"tool_use_id":"toolu_…"}
  ```

  `decision: "block"` gives the same shape with its `reason`. On stdout, `tool_result_meta` is the same as for exit
  code 2 (`non_execution_kind` `permission-rule`, `permission_decision` `reject`/`hook`/`hook`), and the `result`
  lists the call in `permission_denials`.
- **The session's log** keeps that result as for exit code 2, plus, in this build, two fields beside it on the record,
  for all three ways of refusing alike:

  ```json
  {"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"PreToolUse:Bash hook error: <reason>","is_error":true,"tool_use_id":"toolu_…"}]},"toolUseResult":"Error: PreToolUse:Bash hook error: <reason>","toolDenialKind":"permission-rule","permissionDecision":{"decision":"reject","source":"hook","reasonType":"hook","reasonCode":"hook:PreToolUse"},"…":"…"}
  ```

  The earlier check on `2.1.332` did not see `permissionDecision` in the log; it may have been there and missed, or be
  new. Either way, older logs cannot be counted on to have it.

`continue: false`, which stops Claude rather than refusing one call, was not tried.

#### SessionStart hooks: when they come, and the log (SA-417)

Tested on 2026-12-09 against `2.1.340`, the native `claude.exe` on Windows 11, `haiku`, with the chat's own flags plus
`--include-hook-events`, `--setting-sources project` and `--strict-mcp-config`, in a throwaway folder: once with three
SessionStart hooks that finished after about 0.3 s, 0.9 s and 1.8 s and a prompt asking for two Bash calls and then a
word, and once with four: exit code 1, JSON with a `systemMessage`, JSON with only `additionalContext`, and exit code 2.
Startup, resume and compact records from Chat here sessions' own logs (`entrypoint: "sdk-cli"`) were read as well.

- **On stdout** every SessionStart `hook_response` comes right after the process starts, before the turn's `init` and
  before the prompt's replay, in the order the hooks **finish**, not the order they are listed in. Chat here starts the
  process when a message is sent, so they arrive after that message's bubble and before Claude's first word.
- **In the log** each run is an `attachment` record, written as it finishes, in the same order:

  ```json
  {"type":"attachment","attachment":{"type":"hook_success","hookName":"SessionStart:startup","toolUseID":"<id>","hookEvent":"SessionStart","content":"<stdout, or a <persisted-output> 2 KB preview>","stdout":"<all of it>","stderr":"","exitCode":0,"command":"<command>","durationMs":492,"hookKinds":["ProjectHookText"]},"uuid":"<uuid>","…":"…"}
  {"type":"attachment","attachment":{"type":"hook_non_blocking_error","hookName":"SessionStart:startup","toolUseID":"<id>","hookEvent":"SessionStart","stderr":"Failed with non-blocking status code: <stderr, or No stderr output>","stdout":"<stdout>","exitCode":1,"command":"<command>","durationMs":362},"…":"…"}
  {"type":"attachment","attachment":{"type":"hook_cancelled","hookName":"SessionStart:startup","toolUseID":"<id>","hookEvent":"SessionStart","command":"<command>","durationMs":2333,"timedOut":true,"timeoutMs":2000},"…":"…"}
  ```

  Every hook of one start shares the `toolUseID`. A stderr may instead start `[<command>]: `. Exit code 2 is a
  `hook_non_blocking_error` too: SessionStart cannot block. A JSON `systemMessage` adds a `hook_system_message`
  (`content`) beside its `hook_success`, and JSON `additionalContext` a `hook_additional_context`; both say again what
  the `hook_success` has. The record uuids differ from the stream's `hook_response` uuids.
- **Where in the log:** a new session's come first in the file (`parentUuid` null for the first); a resume's and a
  compaction's just before the next `user` record. So by the time the prompt's record is logged, its start's hooks are.

### What the chat and the transcript do with SessionStart hooks (SA-417)

One start's SessionStart hooks are one collapsed row at the head of the reply, "SessionStart hooks (3)", or "(3, 1
failed)" when any failed, which opens to each hook's line in the order they finished (`renderStartHooks` in
`src/loggedHooks.ts`). The same markup live and logged, so the log taking over moves nothing and changes no size:

- **Logged** (`parseTranscript`): `hook_success`, `hook_non_blocking_error` and `hook_cancelled` attachments whose
  hook is a SessionStart one (main thread only) are read by the same rule as `hookRun` (`loggedStartHook`), from the
  full `stdout`, with Claude Code's stderr prefixes and its `No stderr output` taken off, so a hook says the same words
  on both sides. A quiet hook, or one with only `additionalContext`, shows nothing. They are kept until the next prompt
  or command, whose reply then opens with them (an assistant entry with a `hooks` part is placed as soon as the prompt
  is, and Claude's records join it; the entry takes the time of Claude's first record, not the prompt's). In a forked
  log, a `<synthetic>` "No response requested." that lands first in that entry is still dropped when the other
  branch's answer comes, and the row moves to the head of that answer. A later start before any prompt replaces an earlier one (a different
  `toolUseID`); a start with no prompt after it shows nothing yet. This holds for every session, run in a terminal too.
- **Live** (`LiveChat.startHook`): SessionStart `hook_response`s gather in one row after the newest sent bubble,
  whose id it keeps. The row goes at the log read that drops that bubble, since the log then has its hooks too, and
  never at the turn's `result`. A SessionStart exit code 2 reads "failed (exit code 2)", not "blocked this", as the log
  has it. A start with no bubble before it (a compaction in the middle of a turn) goes with its turn, as other hook
  lines that only printed something do; its logged row then appears at the next prompt, a small move in a rare case.
- **The page** keeps a row the user opened open (`hooksOpen` in `media/transcript.js`, by `data-hooks-key`, a hash of
  the lines), when the live reply is drawn again and when the logged row takes the live one's place.

Other hooks (PreToolUse, UserPromptSubmit, Stop, …) keep their own lines as item 1 below says.

### The to-do list

**In this build neither to-do tool is on by default.** With `haiku` and no settings, `init`'s `tools` listed neither
`TodoWrite` nor `TaskCreate`, and a `ToolSearch` for them found nothing. The bundled code turns them on for some
providers and models, and otherwise only with `CLAUDE_CODE_ENABLE_TODO_TOOLS`. With it set, the task tools came:
`TaskCreate`, `TaskUpdate`, `TaskList` and `TaskGet`. With `CLAUDE_CODE_ENABLE_TASKS=0` as well, `TodoWrite` came
instead. None of this machine's own session logs had a call to either, so most sessions here will never show a list.
Older builds, other models and other providers do use them.

`TodoWrite` sends the whole list each time; its result's `tool_use_result` has the list before and after:

```json
{"type":"assistant","message":{"id":"msg_…","content":[{"type":"tool_use","id":"toolu_…","name":"TodoWrite","input":{"todos":[{"content":"Count to three","status":"in_progress","activeForm":"Counting to three"},{"content":"Say hi","status":"pending","activeForm":"Saying hi"}]},"caller":{"type":"direct"}}],"…":"…"},"session_id":"<session-id>","uuid":"<uuid>"}
{"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_…","type":"tool_result","content":"Todos have been modified successfully. …"}]},"tool_use_result":{"oldTodos":[],"newTodos":["…the list…"]},"…":"…"}
```

`TaskCreate` adds one item and `TaskUpdate` changes one by id. The id comes only in the create's result:

```json
{"type":"tool_use","id":"toolu_…","name":"TaskCreate","input":{"subject":"Count to three","description":"Count to three","activeForm":"Counting to three"}}
{"type":"tool_result","tool_use_id":"toolu_…","content":"Task #1 created successfully: Count to three"}
{"type":"tool_use","id":"toolu_…","name":"TaskUpdate","input":{"taskId":"1","status":"in_progress"}}
{"type":"tool_result","tool_use_id":"toolu_…","content":"Updated task #1 status"}
```

The `TaskCreate` result's `tool_use_result` is `{"task":{"id":"1","subject":…}}`, and `TaskUpdate`'s has
`statusChange` (`from`, `to`). The task tools also keep the list on disk, one JSON file per task under
`~/.claude/tasks/<session-id>/`; the chat does not read that folder. Statuses are `pending`, `in_progress` and
`completed`; `TaskUpdate` also takes `deleted`.

### What the chat does with this (SA-121)

1. **Hook notices.** `chatArgs` passes `--include-hook-events`. Each `hook_response` is read by `hookRun` in
   `src/loggedHooks.ts` (SessionStart ones go in their start's row instead, see above): exit code 2, or a block or deny in JSON on stdout, is **blocked**; another non-zero exit code,
   or an `error` or `cancelled` outcome, is **failed**; exit code 0 with something printed **ran**. A hook that ran and
   printed nothing is not shown, since a notice for every quiet `Stop` or prompt hook would bury the reply.
   `hook_started` is never shown. The notice is one small line where it happened in the reply: "PreToolUse:Bash hook
   blocked this: <reason>", "<name> hook failed (exit code 1): <stderr>", or "<name> hook: <stdout>", clipped to 600
   characters. A block or a failure stays until the next message, as an error does, so the reason is still there after
   the reply; one that only printed something goes with its turn. A call refused by a hook (`tool_result_meta` source
   `hook`) shows as declined, not failed. The log keeps the call (its `assistant` record) before the hook runs, so a
   log read during a slow hook drops the live row; the logged transcript then reads the refusal from the result
   alone: an error tool result whose text starts with `PreToolUse[:<matcher>] hook error:` (`isHookRefusal` in
   `src/sessionParser.ts`, SA-140), whether the hook exited with code 2 or refused in JSON, or whose record has
   `permissionDecision` `{decision: "reject", source: "hook"}` (SA-141; read only when the record has one tool
   result, since the field is one per record), is drawn as "Declined by a hook", not failed, and the Session details
   panel does not count it as a failure. A call the user denied is declined the same way, drawn as "Declined"
   (SA-229): an error result whose text is one of the chat's own deny messages (`src/denyMessages.ts`, Deny with
   note's prefix included) or Claude Code's terminal rejection ("The user doesn't want to proceed with this tool
   use. The tool use was rejected …", seen 2.1.219 to 2.1.333), or whose lone-result record has `permissionDecision`
   `{decision: "reject", source: "user_reject"}` (2.1.293 on) or `toolDenialKind: "user-rejected"`. The user's note
   (after "and said: ", or on the line after "the user said:", or the record's `userFeedback`) shows under the row.
   An AskUserQuestion call is left alone, since its card already says it was skipped. An unknown or broken hook
   event is skipped. A blocked or failed line goes
   when the next message is sent, also one sent from the queue, so queued turns do not pile them up; a keep-warm
   ping's error is never a hook line.

   **Older CLIs.** `--include-hook-events` first appears in Claude Code 2.1.89 (reviewer's check of the npm tarballs:
   absent in 1.0.109 through 2.1.87, present from 2.1.89); every other flag the chat passes is in 1.0.109. An older CLI
   exits 1 at once with `error: unknown option '--include-hook-events'` on stderr, before it reads stdin. The chat
   (and so keep-warm's one-shot run) then remembers that executable for the window's life, starts it again without the
   flag, and sends the same message, so nothing is handed back and no error shows; the chat just has no hook notices.
   Should the stderr line come only after the exit, the message is handed back once with the exit notice, and the
   next start leaves the flag out.
2. **The to-do panel.** Above the chat bar, with the message box (so it is pinned at the bottom and never under the
   pinned header at the top), a Claude Code tab with a chat shows Claude's to-do list: a head line with how many items
   are done and the one in progress, which folds the list away (the fold is kept for the tab), and the items with
   their status. It starts from the list the session's log leaves (`todoTracker` in `src/insights.ts`, the same reading
   as the details panel's To-dos), and carries it on through the chat's calls the log does not have yet (`liveTodos` in
   `src/chatView.ts`), so it changes as each call arrives, before the log is read again. `TodoWrite` replaces the list;
   `TaskCreate` and `TaskUpdate` change one item, with the create's id read from its result. A call still streaming, or
   one that failed or was declined, changes nothing, and a call the log already has (by `tool_use` id) is not counted
   again: a log read can land after the log records it but before stdout's `assistant` event gives the live piece the
   uuid it is dropped by. The panel is hidden when there is no list, and once every item is
   done and the turn is over. Copilot CLI tabs have no panel.

## 18. Slash commands and skills: `init` and `initialize`

Finding for SA-120, tested on 2026-11-29 against the same `2.1.332`, the native `claude.exe` on Windows 11, `haiku`,
`--setting-sources project`, in a throwaway folder with one project skill (`.claude/skills/demo-skill/SKILL.md`) and one
project command (`.claude/commands/hello-cmd.md`, with an `argument-hint`). One throwaway session, resumed twice; its
log and project folder, the folder and the driver's logs were deleted afterwards.

### What lists them

**`system`/`init`** (every turn, section 2) has three lists of names, without the slash:

```json
{"type":"system","subtype":"init","slash_commands":["demo-skill","hello-cmd","code-review","clear","compact","context","color","focus","model","__remote-workflow","…"],"terminal_slash_commands":["doctor","color","focus","reload-plugins"],"skills":["demo-skill","code-review","…"],"agents":["general-purpose","Explore","…"],"plugins":[{"name":"…","path":"builtin","source":"…"}],"…":"…"}
```

- `slash_commands` is everything the process takes after a `/`: the folder's skills and commands first, then the
  built-in skills and commands (56 names here). Aliases are not listed (`clear`, not `reset` or `new`). `remote-control`
  is not in it (section 10), and a few names are internal (`__remote-workflow`).
- `skills` is the subset that are skills; `agents` are subagents, not commands.
- `terminal_slash_commands` names commands Claude Code marks as the terminal's. It does not mean "refused here":
  `/color red` and `/reload-plugins` worked as turns, `/focus` answered "/focus isn't available here yet", and `doctor`
  ran as a skill.
- There are no descriptions or argument hints in `init`.

**The `initialize` control request** (`{"type":"control_request","request_id":"…","request":{"subtype":"initialize"}}`,
which the chat does not send, section 6) answers with the same commands and more about each:

```json
{"type":"control_response","response":{"subtype":"success","request_id":"…","response":{"commands":[{"name":"hello-cmd","description":"A synthetic command for the probe. (project)","argumentHint":"<name>"},{"name":"clear","description":"…","argumentHint":"[name]","aliases":["reset","new"],"builtin":true},"…"],"agents":["…"],"models":["…"],"…":"…"}}}
```

It came before the turn's `init`, with every name `init`'s `slash_commands` had and none it lacked.

### Sent as a turn

| Typed | What came back |
|---|---|
| `/color red`, `/context`, `/model`, `/reload-plugins` | Handled locally: one synthetic `assistant` text (`Session color set to: red`, a context table, the model and usage), a `result` with `num_turns: 0` |
| `/compact` | A `system`/`compact_boundary`, the summary as a `user` event, `<local-command-stdout>Compacted </local-command-stdout>`, then the `result` |
| `/hello-cmd Bob` (a project command) | An ordinary turn: the command's text, with `$ARGUMENTS` filled in, went to the model |
| `/focus` | `/focus isn't available here yet` |
| `/rc` | `/rc isn't available in this environment.`, with `local_command_outcome` `unavailable_headless` (section 10) |

So a command from `slash_commands` sent as an ordinary user turn mostly works, and the few that do not say so in
the reply.

### What the chat does with this (SA-120)

1. **The list.** `commandsFromInit` in `src/slashCommands.ts` keeps `slash_commands`, `skills` and
   `terminal_slash_commands` from each `init`. It skips anything that is not a plain name, internal ones (`__…`)
   included. An `init` without a `slash_commands` array (an older CLI) gives none and changes nothing.
2. **By folder.** A project's own commands come from its folder, so the extension keeps the newest list per folder,
   in memory and in globalState (at most 30 folders). A tab drawn later, also in the next window, starts with it.
   Every turn's `init` repeats the list, and only a change is sent to the open tabs of that folder.
3. **The menu.** `/` at the start of an empty box in Chat here opens it (SA-188 below adds a `/` later in the message): first what Chat here handles itself (`/rc`
   and `/remote-control`, `/clear`, `/reset` and `/new`), then Claude Code's names in its order, each tagged skill or
   command, and those in `terminal_slash_commands` tagged terminal ("may not work here"). Picking one puts `/name ` in
   the box and sends nothing. A command typed out in full still goes with one Enter.
4. **Before SA-142, not used:** `initialize`. With nothing stored yet, the menu had Chat here's own commands until
   the first turn's `init` came (SA-187 below changes that). Copilot CLI tabs have no menu: Copilot reports no list, and Chat here handles no
   command there.

### The `initialize` reply, probed again (SA-142)

Tested on 2026-11-29 against the same `2.1.332`, the native `claude.exe` on Windows 11, `haiku`,
`--setting-sources project`, with the chat's own flags (`-p`, stream-json both ways, `--verbose`,
`--replay-user-messages`, `--permission-prompt-tool stdio`, `--permission-mode default`), in a throwaway folder with the
same project skill and command as above. Four throwaway runs of one turn each; the driver, the folder and its
sessions' logs were deleted afterwards.

- **The request** is `{"type":"control_request","request_id":"…","request":{"subtype":"initialize"}}`, with nothing
  else in `request`. The SDK's own fields (hooks, MCP servers, a system prompt) are all optional.
- **Its reply** is `control_response` / `success` with a `response` of these keys: `commands`, `agents`,
  `output_style`, `available_output_styles`, `user_output_styles_dir`, `models`, `account`, `pid`,
  `claude_code_version`, `current_permission_mode`, `remote_control_available` and a dozen more flags,
  `session_state`, `capabilities`.
- **Each entry of `commands`** has `name`, `description` (always a string; a project one ends in ` (project)`; the
  longest built-in ran to 1,436 characters) and `argumentHint` (a string, `""` when it takes nothing). Some have
  `aliases` (`clear`: `["reset","new"]`, `code-review`: `["review"]`, `usage`: `["cost","stats"]`, `config`:
  `["settings"]`) and `builtin: true`; a folder's own skills and commands have neither.
- **The same names as `init`**, in the same order: 57 here, none in one and not the other.
- **Timing.** Written ahead of the first user line, it was answered about 0.5 s after the start, before the turn's
  `init` (0.7 s), and the turn's `result` came at 1.7 s, against 1.6 s in a run that sent it only after the `init`.
  Written after the turn's `init` came, it was answered at once, mid-turn. Sent twice, both were answered, the second with the same
  list: no "already initialized" error.
- **Nothing else changes.** After it, a tool call still came as a `can_use_tool` request on stdout (section 6), and
  the deny the driver sent ended it as before.

What the chat does with it (`askCommandDetails` and `initializeReply` in `src/claudeChat.ts`, `detailsFromInitialize`
and `withDetails` in `src/slashCommands.ts`):

1. Only a chat that shows the menu (it has `onCommands`) sends `initialize`, once per process, as the process starts,
   with the message right behind it. Nothing waits for the reply.
2. The reply's details (the description on one line, cut to 300 characters; the argument hint; the aliases that are
   plain names) go with every `init` list that process reports. A reply after the `init` sends that list again.
3. A refusal (`subtype: "error"`), a reply without a `commands` array, or no reply at all (an older CLI) leaves the
   lists names only, as before. A process that writes only that reply and dies still gives the message back to the
   box (section 1a).
4. The details are stored with the list per folder. A list stored before SA-142 has none and loads as names only.
5. The menu row shows the description (else Chat here's own note) and the argument hint; the tooltip has the full
   description, the terminal note and the aliases. Typing an alias finds its command, after the names typed out in
   full and before the names that start with the word, and the row shows which alias matched. An alias typed out in
   full goes with one Enter, as typed.

### `initialize` with no turn: the list before the first message (SA-187)

Tested on 2026-12-01 against `2.1.333`, the native `claude.exe` on Windows 11, with no model asked. A throwaway folder
held one project skill (`.claude/skills/probe-skill/SKILL.md`) and one project command (`.claude/commands/probe-cmd.md`);
the user's own skills and plugins were the machine's. The process was started there with `-p`, stream-json both ways,
`--verbose`, `--no-session-persistence` and `--strict-mcp-config`, sent the `initialize` request alone and no user line,
and its stdin closed 6 s later. Two runs; the driver and the folder were deleted afterwards.

- **It answers with no turn.** The reply came about 0.5 s after the start, with all 80 names: the folder's skill and
  command (each description ending ` (project)`), the user's skills (no suffix), plugin skills (`(plugin) …` at the
  start of the description, some with an alias without the plugin's prefix), and the built-ins (`builtin: true`).
  Entries had one field more than in section 18, `hostLineRunsOwn` (on `compact`), which the parser skips.
- **No `init` comes without a turn.** In 6 s, stdout had the reply and, in the first run, a SessionStart hook's
  `hook_started` and `hook_response`: the user's hooks run as the process starts.
- **The reply does not say which names are skills.** A folder's skill and command look the same (`description`,
  `argumentHint`); so do a user skill and a user command. Only `init`'s `skills` says, and only a turn brings one.
- **`--settings '{"disableAllHooks":true}'`** (a JSON string as the value; no shell involved) stopped the hook events,
  and the reply was the same 80 names, at 0.43 s.
- **Nothing is written.** No folder for it appeared under `~/.claude/projects`, and with stdin closed the process exited
  by itself with code 0.

What the chat does with this (`src/commandProbe.ts`, and `commandsFromInitialize`, `fallbackReported` and
`storedKinds` in `src/slashCommands.ts`):

1. **A folder with no list** (nothing reported there, in this window or stored) shows the newest stored list of any
   folder, without the names whose description ends in ` (project)` (that folder's own), marked in the menu "Not yet
   confirmed for this folder". A list stored before SA-142 has no descriptions and keeps every name.
2. **When the menu opens** in such a tab (a `/` typed), the page asks, and one short process runs in the session's
   folder with `-p`, stream-json both ways, `--verbose`, `--no-session-persistence`, `--strict-mcp-config` and
   `--settings <SHORT_CHECK_SETTINGS>`, as the usage check (section 11): no hook and no cloud sign-in command runs. The
   list is the same with and without those settings (tried with `2.1.357` on Bedrock, Vertex and with telemetry on; SA-842).
   It is sent `initialize`, and once the reply comes, `get_settings`, for whether an `apiKeyHelper` is set. With none its
   stdin closes, and it is killed if still there 3 s later. With one, stdin stays open until the helper is known to have
   finished, for 5 s at most, and then the process is killed with everything it started, as in section 11; the menu has
   its list before that. Opening a tab starts nothing.
3. **The reply is the folder's list**, stored as an `init`'s would be, and sent to the folder's open tabs. A name is
   marked a skill when any stored list said so, or when `.claude/skills/<name>` exists in the folder, `skills/<name>`
   under `CLAUDE_CONFIG_DIR` (else `~/.claude`), or a plugin's skill folder (SA-191, below), or when the reply gives it
   an `anthropic-skills:` name or alias (a skill claude.ai syncs, SA-319, below). The first turn's `init`
   replaces the list with its own, as before. A list a turn's `init` brought while the probe ran wins over the probe's.
4. **One per folder at a time;** a second ask joins the running probe. One that fails (no executable, an exit before
   the reply, a refusal, 20 s without a reply) is logged to the SessionsAI Chat output channel, the menu keeps the
   provisional list and its mark, nothing shows in the chat, and that folder is not probed again for 10 minutes.
5. **Never for Copilot CLI**, whose tabs have no `/` menu. MCP servers' prompts (`--strict-mcp-config` starts none)
   are not in the probe's list; the first turn's `init` brings them, and a probe after that keeps them (point 7).
6. **A folder with a stored list is checked too (SA-193),** so a skill added to `.claude/skills/` since the list was
   stored shows before the first message. When the menu opens in a tab whose chat has not started, the page asks once,
   and the same probe runs, at most once per folder per window, answered or not. The menu shows the stored list at
   once and is sent the reply only when it differs; it updates in place, open or not. A list a turn's `init` brought
   in this window while the probe ran wins. A probe that fails is logged, the stored list stays, and nothing shows in
   the chat. A tab whose chat has started asks nothing, since each turn's `init` brings the list.
7. **The MCP prompts of the list the reply replaces stay** (`withMcpPrompts`). Claude Code names an MCP server's prompt
   `mcp__<server>__<prompt>` in `slash_commands` (seen with a server that has one, in SA-320's run below). The probe
   starts no MCP server, so its reply never has them. Each
   one in the folder's list that the reply lacks goes back after the name it followed there, with its description,
   and the "differs" check runs after that, so a folder whose list has not changed is sent nothing and stores the
   same list. A turn's `init` still replaces the whole list, so a prompt that is gone goes then.

### Where the user's plugins' skills are (SA-191)

Checked on 2026-12-06 against `2.1.337`, the native `claude.exe` on Windows 11, on a machine with five plugins installed
from a marketplace and two synced from claude.ai: the folders under `~/.claude/plugins`, and one throwaway run in an
empty temporary folder (`-p`, stream-json both ways, `--verbose`, `haiku`, `--no-session-persistence`,
`--strict-mcp-config`, hooks off) that sent `initialize` and one short turn, to compare the reply and `init` with the
folders. The folder was deleted afterwards.

- **Installed plugins** are listed in `<config>/plugins/installed_plugins.json` (`<config>` is `CLAUDE_CONFIG_DIR`, else
  `~/.claude`): `{"version": 2, "plugins": {"<plugin>@<marketplace>": [{"scope": "user", "installPath": "…", "version":
  "…", "installedAt": "…", "lastUpdated": "…", "gitCommitSha": "…"}]}}`. A project or local install has `scope` `project`
  or `local` and a `projectPath`. Claude Code's own strings mention converting a version 1 file, so the reader also takes a
  single object in place of the array. `installPath` is a folder under `<config>/plugins/cache/<marketplace>/<plugin>/<version>`;
  old versions stay in `cache` beside it, so the cache folder is not the list.
- **Plugins synced from claude.ai** are not in that file. They are folders in `<config>/plugins/synced/<account>/`, one
  per plugin, some named by an id (`2ca4e30e-…`), so the name comes from the folder's manifest only. `init`'s `plugins`
  names their source `<plugin>@synced`.
- **A plugin folder** has its manifest in `.claude-plugin/plugin.json` (`name`, `description`, `version`, `author`), its
  skills in `skills/<name>/SKILL.md` and its commands in `commands/<name>.md`. The manifest's `name` is the prefix.
- **What Claude Code lists:** a plugin's skill as `<plugin>:<skill>` in `slash_commands` and in `skills`; a plugin's
  command as `<plugin>:<command>` in `slash_commands` only (here `claude-md-management:revise-claude-md` and
  `feature-dev:feature-dev`). In the `initialize` reply both look alike: the description of an installed plugin's starts
  with `(<plugin>) `, a synced plugin's has a `descriptionEnding` of ` (claude.ai sync)` (a field the parser skips), and
  some skills have an alias without the prefix. So only the folders tell a plugin's skill from its command.
- **Not every skill folder is listed:** a synced plugin had four skill folders and `init` listed two. A name the reply
  does not have is never shown, so a folder too many does no harm.
- **Skills claude.ai syncs on their own** are in `<config>/skills/synced/<account>/<skill>`, below.
- A manifest may also name other skill folders; none on this machine did, and only `skills/` is read.

What the chat does with this (`pluginSkills` and `skillFolders` in `src/skillFolders.ts`): when a probe's reply comes,
every plugin folder that `installed_plugins.json` names (any scope, enabled or not) and every synced plugin folder with
a manifest gives `<plugin>:<folder>` for each folder in its `skills`, and those names are marked skills, as the
folder's and the user's own skill folders are. Plugin commands stay commands. The reply decides which names are shown.

### Skills claude.ai syncs (SA-319)

Checked on 2026-12-06 against `2.1.337`, the native `claude.exe` on Windows 11, on an account with 14 skills synced from
claude.ai: their folder, the bundle, and two throwaway runs in an empty temporary folder (`-p`, stream-json both ways,
`--verbose`, `--no-session-persistence`, `--strict-mcp-config`, hooks off), one that sent `initialize` alone and one
that also sent one short `haiku` turn. The folder was deleted afterwards.

- **The folder** `<config>/skills/synced/<account>/` has one folder per skill (`<name>/SKILL.md`), and Claude Code's
  own `.staging/`, `.last-complete-round` and `manifest.json` (`{lastUpdated, skills: [{skillId, name, description,
  source, updatedAt}]}`, `source` `anthropic` or `anthropic-example`). No file there names a prefix.
- **The prefix is Claude Code's own.** `anthropic-skills` is a constant in its code, with helpers that add it to a
  name and strip it, used for skills it loaded from the synced folder. Its log has a line saying that synced skills
  "answer only to anthropic-skills:<name> this session because their bare names cannot be checked for collisions". So
  a synced skill normally answers to both its bare name and the prefixed one.
- **The `initialize` reply alone** listed 13 of the 14 under the **bare** name, with `aliases:
  ["anthropic-skills:<name>"]`, a `descriptionEnding` of ` (claude.ai sync)` and no `builtin`. The 14th had the same
  bare name as an installed plugin's skill (`<plugin>:<plugin>`, with the bare name as its alias). It was listed the
  other way round: as `anthropic-skills:<name>`, with the bare name as its alias.
- **The first turn's `init`** lists all 14 in `slash_commands` and `skills` as `anthropic-skills:<name>`, whichever
  way the reply had them. The reply's details are keyed by the reply's names, so a bare-named one is in them only as
  an alias of `<name>`.
- **Not seen:** the bundle has a second prefix, `claude-ai:`, in a function that normalises names. It was in no list
  here, so it is not handled. A plugin that follows synced skill state may also carry `anthropic-skills:` names; the
  bundle treats them as skills too, but none was seen.

What the chat does with this (`commandsFromInitialize` in `src/slashCommands.ts`): an entry of the reply whose `name`
or any of its `aliases` starts with `anthropic-skills:` (in any case) is marked a skill, under the name the reply gives.
That covers both shapes above, needs no account folder, and does not depend on which form won a collision. The synced
folder is not read: it would have to guess which form is the name. A `descriptionEnding` alone marks nothing, since a
synced plugin's command has the same one.

**Which name the menu shows (SA-321).** The menu's rows are the names the current list has, and the reply's details
only add to them:

- **Before the first message** the list is the probe's reply, so a synced skill's row is the reply's name: `/<name>`
  for most, `/anthropic-skills:<name>` for one whose bare name collides. Its aliases are the other form.
- **After the first turn** the list is that turn's `init`, so every synced skill's row is `/anthropic-skills:<name>`.
  `init` is what the process says it takes, and in a collision the bare name is another command's, so the row is not
  renamed back. `withDetails` gives an `init` name the reply has only as an alias that entry's details (description,
  argument hint, `builtin`), with the entry's name first among its aliases, so the row keeps its description and typing
  the bare name still finds it. It takes nothing when two entries have the alias (in the collision above, the synced
  skill and the plugin's skill both alias `<name>`, so a bare `<name>` would get neither), or when the entry's own name is in the list too, as a name listed
  beside its alias is a command of its own.

### A `/name` later in the message (SA-188)

Tested on 2026-12-01 against `2.1.333`, the native `claude.exe` on Windows 11, `haiku`, `--setting-sources project`,
`-p`, stream-json both ways, `--verbose`, `--replay-user-messages`, `--no-session-persistence`, `--strict-mcp-config`
and `--settings '{"disableAllHooks":true}'`, in a throwaway folder with one project skill (`probe-skill`, whose text
asks for a codeword) and one project command (`probe-cmd`, another codeword). Eight one-turn runs with nothing saved;
the folder and its outputs were deleted afterwards.

**Claude Code expands a `/name` only at the start of the message.** `/probe-skill` alone came back on the replay as
`<command-message>probe-skill</command-message>\n<command-name>/probe-skill</command-name>` and was answered with the
codeword, with no tool call, even with the Skill tool disallowed. Anywhere else the text goes to the model as typed
(the replay is the text unchanged), and what happens is up to Claude:

| Sent | What came back |
|---|---|
| `Hi there. Please use /probe-skill now.`, Skill tool disallowed | No expansion. Claude looked for the skill with Glob and Read and found its file. |
| The same, Skill tool allowed (the default; it asked no permission) | Claude called `Skill` with `{"skill":"probe-skill"}`; the result `Launching skill: probe-skill` and the skill's text as a synthetic (`isSynthetic`) user message followed, and it answered with the codeword. |
| `Write one sentence about rain in the style /probe-skill asks for.` | The same `Skill` call, from a looser mention. |
| `Ok so /probe-cmd please` (a project command) | `Skill` with `{"skill":"probe-cmd"}`: the command's text was loaded the same way. |
| `Before anything, use /dataviz. …` (a bundled skill, `builtin: true` in `initialize`) | Loaded with `Skill`. |
| `Something seems off here, please /debug it. …` (a built-in skill, in `init`'s `skills`) | Not loaded: Claude said there was no `/debug` skill in its list. |
| `Tell me a fact about rain. Then /compact` | No `compact_boundary`; Claude answered and said `/compact` is a command only the user can run. |

So a skill named later in a message is loaded by Claude, through its Skill tool, which needs no permission; a built-in
command is not run. A folder's or the user's own commands load the same way, but `init` does not list them among the
skills, and neither `init` nor `initialize` says which built-in skills Claude may load itself (`debug` and `dataviz`
are both `builtin: true` and both in `skills`).

**A plugin's command loads the same way (SA-194).** Checked on 2026-12-06 against `2.1.337`, the native `claude.exe` on
Windows 11, `haiku`, `--setting-sources project`, `-p`, stream-json out, `--verbose`, `--no-session-persistence`,
`--strict-mcp-config` and hooks off, in an empty throwaway folder, with a synthetic plugin loaded by `--plugin-dir`: a
manifest named `probe-plugin` and one command, `commands/probe-pcmd.md`, whose text asks for a codeword. One run of
one turn, and one run that sent only `initialize`; the folders were deleted afterwards.

- `init` listed `probe-plugin:probe-pcmd` in `slash_commands` and not in `skills`.
- The `initialize` reply's entry was `{"name":"probe-plugin:probe-pcmd","description":"(probe-plugin) A synthetic plugin
  command for the probe","argumentHint":""}`: no `builtin`, like a folder's own command.
- `Ok so /probe-plugin:probe-pcmd please` went to the model as typed; Claude called `Skill` with
  `{"skill":"probe-plugin:probe-pcmd"}` and answered with the codeword.

So every command the reply lists without `builtin` (a folder's, the user's, a plugin's) is one Claude loads when it is
named later in the message.

**An MCP prompt does not (SA-320).** Checked on 2026-12-06 against `2.1.337`, the native `claude.exe` on Windows 11,
`haiku`, with the chat's flags (`-p`, stream-json both ways, `--verbose`, `--replay-user-messages`,
`--permission-mode default`) and `--setting-sources project`, `--no-session-persistence`, hooks off, and
`--mcp-config <file> --strict-mcp-config`, so the one MCP server was a synthetic stdio one: a short Node script that
offers no tools and one prompt, `codeword` (one optional argument), whose `prompts/get` returns a user message asking
for a codeword, and that logs every method it is sent. Each run sent `initialize`, then one user line. Three runs of one
turn; the folder was deleted afterwards.

- **Where it is listed.** `init` listed `mcp__probe__codeword` in `slash_commands`, not in `skills`, with the server in
  `mcp_servers` as `{"name":"probe","status":"connected","source":"dynamic"}`. The `initialize` reply, answered before
  the server connected, did not list it. The server was sent `initialize`, then `prompts/list`. (A
  `system`/`commands_changed` event came before `init` too; it does list the prompt, under another name: see SA-326
  below.)
- **At the start of the message** (`/mcp__probe__codeword` alone) it ran: the replay was
  `<command-message>mcp__probe__codeword</command-message>\n<command-name>/mcp__probe__codeword</command-name>`, the
  server was sent `prompts/get` for `codeword`, and the answer was the codeword, with no tool call.
- **Later in the message** (`Ok so /mcp__probe__codeword please`) the text went to the model as typed. Claude called
  `ToolSearch` (`No matching deferred tools found`) and `Glob` for an `.mcp.json`, then said it had no tool that runs an
  MCP prompt and that typing the command at the prompt itself should run it. No `Skill` call, no `prompts/get`.
- **Asked for the Skill tool by name** (`Use the Skill tool to run /mcp__probe__codeword now.`), Claude called `Skill`
  with `{"skill":"mcp__probe__codeword"}` and got `<tool_use_error>Unknown skill: mcp__probe__codeword</tool_use_error>`.
  No `prompts/get`.

So an MCP prompt runs only at the start of a message: the Skill tool refuses it, and Claude has no other way to load it.
The mid-message refusal comes from the tool, not from the model's judgement, though this was one run on `haiku`.

**Where an MCP prompt's description is (SA-326).** Checked on 2026-12-08 against `2.1.340`, the native `claude.exe` on
Windows 11, `haiku`, with the same flags and a synthetic stdio server like SA-320's (one prompt, `codeword`, described
`Synthetic probe prompt that asks for a codeword`, one optional argument). Each run sent `initialize` at once, a
one-line user message (`Say ok.`) at once or 6 s later, and a second `initialize` after the turn's `result`. Two runs of
one turn; the folder was deleted afterwards.

- **The `initialize` reply at start never lists it**, by either name, in both runs: it came at about 1 s, before the
  server connected. The chat sends `initialize` only at the start, so the chat never sees the prompt there.
- **A `system`/`commands_changed` event follows,** about 0.2 s after the reply and before `init`, with the user message
  sent at once or 6 s later: one event in these runs, which had one server (with more servers there is one per server
  that connects; see SA-399 below). Its keys are `type`, `subtype`, `commands`, `uuid`, `session_id` and `written_at`,
  and `commands` is the reply's list (entries shaped like the reply's) plus one entry:

  ```json
  {"name":"probe:codeword (MCP)","description":"Synthetic probe prompt that asks for a codeword","argumentHint":""}
  ```

  So it does carry the description, but under a **display name**, `<server>:<prompt> (MCP)`, not the
  `mcp__<server>__<prompt>` that `init`'s `slash_commands` lists and that runs. SA-320's note that this event did not
  list the prompt looked only for `mcp__` names. The argument was not in `argumentHint`.
- **A second `initialize` after the turn** lists the same `probe:codeword (MCP)` entry, so the reply has the prompt
  once the server has connected, under the display name too.

**How a display name maps to the `mcp__` name (SA-399).** Checked on 2026-12-09 against `2.1.340`, the native
`claude.exe` on Windows 11, `haiku`, with the same flags and several synthetic stdio servers (no tools, prompts named on
the command line, each described `Synthetic probe prompt <name>`). Each run sent `initialize`, `Say ok.`, and a second
`initialize` after `result`. Two runs; the folder was deleted afterwards.

| Server / prompt | `commands_changed` entry name | `init` `slash_commands` name |
|---|---|---|
| `probe-dash_Under` / `plain` | `probe-dash_Under:plain (MCP)` | `mcp__probe-dash_Under__plain` |
| `probe.dots` / `code.word` | `probe.dots:code.word (MCP)` | `mcp__probe_dots__code.word` |
| `probe.dots` / `a__b` | `probe.dots:a__b (MCP)` | `mcp__probe_dots__a__b` |
| `probe.dots` / `x:y` | `probe.dots:x:y (MCP)`, with `aliases: ["mcp__probe_dots__x:y"]` | `mcp__probe_dots__x:y` |
| `probe.dots` / `slash/name` | `probe.dots:slash/name (MCP)` | `mcp__probe_dots__slash/name` |
| `probe.dots` / `Mixed` | `probe.dots:Mixed (MCP)` | `mcp__probe_dots__Mixed` |
| `prōbe` / `plain` | `prōbe:plain (MCP)` | `mcp__pr_be__plain` |
| `probe spaced` / `plain` | `mcp__probe_spaced__plain` (no display name) | `mcp__probe_spaced__plain` |
| any server / `Mixed Case`, `say hi` | not listed | not listed |

- **The server name is normalised**: every character outside `[A-Za-z0-9_-]` becomes `_`, case kept. **The prompt
  name is not**: dots, colons, slashes, `__` and case all stay.
- **A server name with a space** is listed under its `mcp__` name, not a display name. **A prompt name with a space**
  is listed nowhere.
- **One `commands_changed` per server that connects**, each with the whole list so far (2 or 3 per run here, with 2
  or 3 servers), all before `init` in these runs. A server slow to connect could send its event after `init`.
- The second `initialize` lists the same entries.
- Not checked: a server name with a character outside the Basic Multilingual Plane (an emoji), which may become one
  `_` or two.

What the chat does with this (`mcpDetailsFromCommandsChanged` in `src/slashCommands.ts`, `commandsChanged` in
`src/claudeChat.ts`): it reads every `commands_changed` event a chat's process sends and keeps the MCP prompts'
details by `mcp__` name, adding each event's to the ones before (a later event wins for a name both give), never in
their place. An entry under an `mcp__` name, or with an `mcp__` alias, is taken as that name. A display name gives a
name for each place its `<server>:<prompt>` could split, since a server name may hold a colon; only a name the `init`
list has is ever shown, so a wrong split costs nothing, and a name two entries give different details for is dropped:
a row with no description is better than one with another prompt's. The `initialize` reply's commands in the event,
and entries of another shape, are skipped. The details go with the `init` list to the folder's stored list, and an
event after `init` sends that list again. The `/` menu's probe starts no MCP server, so the stored descriptions stay
across a probe (`withMcpPrompts`). The e2e stand-in sends one event after its `initialize` reply, as Claude Code does,
and `slash-menu-skill-added` checks the MCP prompt's row shows its description before and after a probe.

**An MCP prompt's name may hold a `/` (SA-403).** Since the prompt part is kept as it is, `init` can list
`mcp__probe_dots__slash/name`. Every other name the chat reads (`slash_commands`, `skills`, `terminal_slash_commands`,
the `initialize` reply's names and aliases, and the stored lists) keeps the rule `[A-Za-z0-9][\w.:-]{0,79}`, with no
`/`; a name starting `mcp__` may also hold `/`, at the same length (`MCP_NAME` in `src/slashCommands.ts`). The menu
lists it under that name, and picking it puts the whole name in the box. Since the `/word` the menu opens for has no
second `/` (below), a word starting `mcp__` is the exception: typing on past its `/` keeps the menu open.

What the chat does with this (`slashAt` and `insertSlash` in `media/mentions.js`, `slashTyped` in
`media/transcript.js`):

1. **Where.** The menu opens for the `/word` the cursor is at the end of: a `/` at the start of the box or after
   whitespace, then no whitespace and no second `/` up to the cursor, and whitespace or the end of the
   box after it. A `/` in a word, a path or a link (`src/a`, `http://`) opens nothing. A word starting `mcp__` may
   hold a second `/`, as an MCP prompt's name can (SA-403).
2. **What.** At the start of the box, the whole list, as before. Later, the rows Claude Code's `init` marks as skills
   (built-in ones included), and, since SA-194, the commands the `initialize` reply lists without `builtin: true`
   (a folder's, the user's and plugins' own, which Claude loads the same way; see below). None of Chat here's own,
   no built-in commands, which would not run, and no MCP prompts (`mcp__…`, which carry no `builtin: true` but which
   the Skill tool refuses, SA-320 above). `detailsFromInitialize` stores `builtin` as `true` or `false` for every name the reply
   lists, and `slashMenu` sets `midMessage` on the rows the page offers there. A list with no such details (an older
   CLI, a refused request, stored before SA-194) offers its skills only, as before. A tab whose list has none of these
   opens no menu mid-message. The few built-in skills Claude will not load itself are offered too, since nothing in
   the lists tells them apart; the user guide says to start the message with those.
3. **Picking** replaces only the `/word` with `/name` and a space (no second space when a space or tab follows; before a
   line break the space goes in, so the cursor stays on that line), keeps the rest of the message, and leaves the cursor after it. Escape closes the menu for that word; Enter on a name typed out in
   full, or with the menu closed, sends.

### A typed skill in the session log (SA-358)

Read on 2026-12-07 from the local Claude Code logs (record types, keys and tag order only, no text): 8 skills typed as
`/name` at the start of a prompt, on CLI `2.1.290` to `2.1.330`, all of the same shape.

1. The command's own record: `type: "user"`, not meta, string content holding the tags message-first,
   `<command-message>name</command-message>\n<command-name>/name</command-name>`, then `\n<command-args>…</command-args>`
   when there are arguments. A plugin's skill is `/plugin:skill`.
2. **The very next record** is the skill's load: `type: "user"`, `isMeta: true`, `turnCompanion: true`, **no**
   `sourceToolUseID`, and content `[{type: "text"}]` whose text starts `Base directory for this skill:`. Its other keys
   are the usual ones (cwd, entrypoint, gitBranch, isSidechain, message, parentUuid, promptId, sessionId, slug,
   timestamp, type, userType, uuid, version). Nothing came between the two in any sample.

What is not a typed skill:

- A **Skill-tool load** writes the same `Base directory` text, but its record carries the call's `sourceToolUseID`. The
  `Skill` tool_use already counts it.
- **Built-in commands** (`/model`, `/clear`, `/effort`, `/compact`, `/config` and others) write the tags name-first and
  are followed by a `<local-command-stdout>` record, a `system` record or a meta caveat, never by a load.
- **Built-in prompt commands and bundled skills** (`/init`, `/fewer-permission-prompts`, `/simplify`) are followed by
  a meta `turnCompanion` text record, but with no `Base directory` line, since they have no folder. Nothing in the log
  tells a bundled skill from `/init`, so neither counts.
- A typed **folder command** (`.claude/commands/x.md`) or **MCP prompt** writes no `Base directory` line either, and is
  not counted, though the Skill tool counts a command Claude loads itself (SA-188 above).

`isTypedSkillLoad` and `commandSkillName` in `src/sessionParser.ts` hold this rule. `parseSession` adds a typed skill to
`skills` (the `skill:` filter), `buildTranscript` sets `typedSkill` on the command's entry (the details panel's Skills
list, through `collectInsights`), and `collectHandoffFacts` puts it on the handoff's Skills line. A newer CLI that logs
the load differently would simply not count, as before.

## 19. `@path` mentions in a user turn

Finding for SA-124, tested on 2026-11-30 against the same `2.1.332`, the native `claude.exe` on Windows 11, `haiku`,
`--setting-sources project --strict-mcp-config`, the chat's stream-json flags (`--verbose --replay-user-messages`),
`--permission-mode dontAsk` and `--disallowedTools "Read Bash Glob Grep"`, so Claude could not open a file itself. A
throwaway folder held `notes.txt` and `my folder/secret file.txt`, each with a different codeword. Three new sessions
of one turn each; their logs, the folder and the driver's files were deleted afterwards.

**A user turn on stdin expands `@path` as the interactive CLI does.** The turn's text is sent as typed:

```json
{"type":"user","message":{"role":"user","content":"What codeword does @notes.txt give? …"},"parent_tool_use_id":null,"session_id":""}
```

| Mention | What happened |
|---|---|
| `@notes.txt` (relative, no quote) | Answered with the file's codeword, with no tool call. |
| `@"my folder/secret file.txt"` (double quotes, `/` on Windows) | The same. |
| `@"my folder"` (a folder) | Claude listed what is in it. |
| `@missing.txt` | Nothing attached; the text stays as typed and Claude said it could not see it. |

**What the log gets.** The user record keeps the text as typed (with `@…`). Right after it comes an `attachment`
record per mention, as Claude Code's other attachments are logged:

```json
{"type":"attachment","attachment":{"type":"file","filename":"<folder>\\notes.txt","content":{"type":"text","file":{"filePath":"<folder>\\notes.txt","content":"<the file's text>","numLines":2,"startLine":1,"totalLines":2}},"displayPath":"notes.txt"},"uuid":"<uuid>","…":"…"}
{"type":"attachment","attachment":{"type":"directory","path":"<folder>\\my folder","content":"secret file.txt","displayPath":"my folder"},"uuid":"<uuid>","…":"…"}
```

What the model is sent is a synthetic Read call and its result as `<system-reminder>`s ahead of the turn (seen in the
`api-request-blob` records), for a folder an `ls`. The `isReplay` echo on stdout is the text as typed. The transcript
parser already skips `attachment` records it has no use for, so a mentioned file's content is not drawn twice.

**Copilot CLI** (1.0.117, the same check on its piped stdin, a throwaway session deleted afterwards) is different:
`@notes.txt` became an entry in the `user.message` record's `attachments` (`type: "file"`, a path and a line count,
not the content), and the model, with its `view` tool denied, said it could not see the file. The quoted
`@"my folder/secret file.txt"` was not recognised at all. See `copilot-chat.md`.

### What the chat does with this (SA-124)

1. **The menu.** `@` at the start of the box or after whitespace, in a Claude Code Chat here tab (a new session's
   tab too), opens a list of the session folder's files and folders (`#mention-menu`). Picking one puts `@path ` in
   the box, or `@"path" ` when the path has whitespace; a folder goes by its name, without a trailing `/`. The text
   handling is `media/mentions.js`, which the page loads before `transcript.js` and the unit tests require.
2. **The list.** `listMentionFiles` in `src/fileMentions.ts`: `git ls-files --cached --others --exclude-standard -z`
   in the folder (so `.gitignore` holds), plus the folders those files are in; outside a repository, or if git
   fails, a breadth-first walk that skips `.git` and `node_modules`. Shallowest first, at most 5,000 entries, in about
   3 s. A folder that is missing gives an empty list and no menu.
3. **When.** The page asks (`mentionFiles`) when an `@` is typed and its list is missing or more than 30 s old;
   filtering is in the page, so no keystroke waits on the disk.
4. **Copilot CLI tabs have the menu without spaced paths** (SA-318): Copilot CLI cannot quote a mention, so a path with
   whitespace or an `@` is left out and the rest go in unquoted. See `copilot-chat.md`.

## 20. An edit's result in the log: `structuredPatch` and `originalFile`

Finding for SA-166, from the key shapes (no content) of the Edit and Write results in 471 local session logs, Claude
Code `2.1.219` to `2.1.333`, and from the `2.1.333` binary. The log's `toolUseResult` for these tools:

| Tool | `structuredPatch` | `originalFile` |
|---|---|---|
| Edit | the hunks, always | the file before, or `null` |
| Write, `type: "create"` | `[]` | `null` |
| Write, `type: "update"` | the hunks, or `[]` when the old file was too large to diff | the file before, or `null` |

A hunk is `{oldStart, oldLines, newStart, newLines, lines}`, line numbers from 1, each line prefixed ` `, `-` or `+`,
with three lines of context: the `diff` package's `structuredPatch`.

**`originalFile` is left out of files over 10,000 characters.** The binary sets it to `null` when it is longer than
`1e4` (`edit_original_file_cut`); the longest one logged was 9,998 characters, and of the edits logged with `null`
whose file still exists, 773 of 808 are 10,000 characters or more now. So about four Edits in five, in these logs,
have no file before. Nothing else in the log has it: a Read result is the file with line numbers, often a range.

MultiEdit is no longer a tool in Claude Code 2.x, and none of these logs has one. Claude Code 1.x named its file
before `originalFileContents`; the parser takes either name.

**What the parser does with this (SA-166):** `parseTranscript` keeps an Edit, MultiEdit or Write's hunks on its tool
part (`patch`, clipped at 2,000 lines or 200,000 characters, with `patchOmitted` counting what was left out), and
where the file before is (`fileBefore`): `{ created: true }` for a Write that created the file, otherwise the result
record's log line and uuid. The text itself is never kept, since it is the whole file on every edit; `readFileBefore`
and `readFileBeforeSession` (`src/loggedEdits.ts`) read it from that line when a diff needs it. As with SA-157, only a
result record holding one tool result is used.

**What Open diff does with this (SA-168):** a call whose result logged hunks or the file before also keeps that record's
line and uuid (`resultRef`), since its `oldString`/`newString`, `content` or `edits` are whole, and the tool part's
`input` and `diff` keep only 4,000 characters. `readEditSides` reads that one line when a row's Open diff is clicked.
With the file before, the right side is the call applied to it (`proposedContent`, from the result's fields, so a
user-modified edit shows what ran); otherwise the diff is the changed text alone: an Edit's old against new text, a
MultiEdit's edits one after another, or an overwriting Write's hunks. An old-style record (neither field) keeps no
`resultRef` and parses as before.

**Checking the line is still the call's (SA-216):** the log can be rewritten between parsing and reading, so both
readers use a line only while it is still that call's result record: the same uuid when the record had one, and its one
`tool_result`'s `tool_use_id` is the call's id (or, for a record with no `tool_use_id` at all, `toolUseResult.filePath`
is the call's file). Otherwise they fall back to what the transcript kept, never to another call's result or file
before. The uuid alone is no guard for a record that has none.

## 21. Rewind and file checkpoints

Finding for SA-125, in its own note: [`rewind-and-checkpoints.md`](rewind-and-checkpoints.md). In short, on `2.1.337`:
the `rewind_files` control request restores files only when the process was started with
`CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` (no flag or setting does it in print mode), and edits made without it
can never be rewound later. The `rewind_conversation` control request takes the conversation back to before a prompt
in the running process, with no checkpointing needed, and leaves the cut turns in the log as a branch.
`--resume-session-at`, with or without `--fork-session`, does the conversation half on the next start.

Chat here's Rewind (SA-324) uses both requests in the chat's own process, only while it is idle: a `rewind_files` dry
run for the confirm, then `rewind_conversation`, then `rewind_files` without `dry_run` when the code goes back too.
`rewind_conversation` refuses a prompt that an earlier process sent (`{"rewound":false,"error":"stale target",
"reason":"stale_target"}`) unless the request also names the latest prompt the client has shown, as
`last_seen_user_message_uuid`. Chat here always sends it. With it, the request works in a process just started with
`--resume` and no turn yet. Section 7 of the note has the probes.

Code Only (SA-330) sends `rewind_files` without `dry_run` alone, after the same dry run: the files go back, and the
conversation is left as it is.

**`/rewind` sent as a turn** (SA-330, tested on 2026-12-08 against `2.1.340`, `haiku`, a throwaway folder, with
checkpointing on, after one ordinary turn in the same process): it is not run. No API call is made, nothing is
rewound, and the turn ends at once. The log gets the command and its answer as `local_command` records:

```json
{"type":"system","subtype":"local_command","content":"/rewind","…":"…"}
{"type":"system","subtype":"local_command","content":"<local-command-stdout>/rewind isn't available in this environment.</local-command-stdout>","…":"…"}
```

Chat here does not send `/rewind` (or `/rewind` with words after it): it stays in the box, and the tab says to use
the Rewind button on a prompt.

## 22. The open file and selected lines: `<ide_selection>` and `<ide_opened_file>` (SA-345)

Findings for SA-345, read from the native `claude.exe` `2.1.337` and checked with two real-CLI probes (`haiku`, a
throwaway folder, the session logs and the folder deleted afterwards): one on `2.1.337` (the plan step) and one on
`2.1.339` (the `@path` check below).

**Two ways Claude Code learns about the editor.** In a terminal connected to an IDE (`/ide`), the IDE's MCP server sends
`selection_changed` notifications (`{selection: {start, end}, text, filePath}`), and the interactive UI turns the latest
one into meta attachments of type `selected_lines_in_ide` and `opened_file_in_ide` on the next prompt. In `-p` mode that
pipeline does not run: `--ide` connects only when exactly one IDE is found, and the selection hook belongs to the
interactive UI. The official VS Code extension's chat panel goes the other way, over stream-json: it adds the context to
the user message as **whole text blocks**:

```json
{"type":"user","message":{"role":"user","content":[
  {"type":"text","text":"What does this do?"},
  {"type":"text","text":"<ide_selection>The user selected the lines 12 to 14 from src/app.ts:\n<the lines' text>\n\nThis may or may not be related to the current task.</ide_selection>"}
]},"parent_tool_use_id":null,"session_id":""}
```

With nothing selected, the block is `<ide_opened_file>The user opened the file <path> in the IDE. This may or may not
be related to the current task.</ide_opened_file>`. Claude Code knows these blocks: it filters whole blocks with these
tags (and `<terminal …>`) out of what the user typed, and its display collapses them. In the probe the model used the
block (it named the file and line), the `isReplay` echo and the user record kept both blocks as sent, and `last-prompt`
held only the typed text.

**`@path` is not expanded in a message of blocks.** Section 19's expansion (an `attachment` record of type `file` and a
synthetic Read before the turn) happens for a message whose `content` is a string. Sent as blocks (the typed text with
`@notes.txt`, then an `<ide_selection>` block), no `file` attachment was logged, and Claude opened the file itself with
a Read call. So Chat here sends no context with a message that has an `@` mention, and none with a slash command.

### What Chat here does with this

1. **Snapshot.** `EditorTracker` (`src/editorTracker.ts`) follows the last text editor: `onDidChangeActiveTextEditor`
   (an `undefined`, a webview taking focus, keeps the last one; so does an editor with no file, such as Output) and
   `onDidChangeTextEditorSelection`, settled for 150 ms. `onDidCloseTextDocument` clears it. Each change gets a number,
   and the last 8 snapshots are kept by number. It runs only while `claudeSessions.chatEditorContext` is on.
2. **Chip.** Each Claude Code Chat here tab is posted `{type: 'editorContext', id, label, title}` (`id: 0` for none),
   with the label relative to that session's folder (`contextLabel` and `sessionPath` in `src/editorContext.ts`). The
   page shows it in `#composer-context` for the `here` target only, greys it out for a `/` or `@` message, and its ×
   hides it until the number changes or a message is sent.
3. **Send.** The page's `chatSend` carries `context: <id>` when the chip shows and nothing holds it back. The extension
   turns that snapshot into the block texts (`contextBlocks`): the selection's text is cut at 20,000 characters with a
   note, a selection ending at column 0 ends on the line before, a notebook cell is `<notebook> (cell N)`, and an
   untitled document is `Untitled-1 (unsaved)` and goes only with a selection. `userLine` writes them after the text and
   before any images. A queued message keeps them; one taken back to the box (Edit, Stop) drops them.
4. **Reading them back.** `splitIdeContext` takes whole blocks with these two tags, in either order, out of a user
   message's content; `classifyUserContent` returns them as `context`, so a prompt's text, the session title, search
   text and handoffs leave them out, and the transcript shows them as chips. A message of blocks alone is a prompt whose
   text names them (`[src/app.ts:7]`), never noise. A block with other wording, or a tag inside other text, stays text.
   `promptText` in `claudeChat.ts` leaves them out too, so a bubble's replay and log record match its typed text.
