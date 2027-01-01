# Chat here with a GitHub Copilot CLI session

What `src/copilotChat.ts` relies on, checked against GitHub Copilot CLI 1.0.93 on Windows (native `copilot.exe` from
winget) on 2026-11-26, with throwaway sessions in a scratch folder.

## Long-lived chat (SA-395)

Since SA-395 a Chat here tab keeps one `copilot --headless --no-auto-update --stdio` process, Copilot CLI's SDK runtime
(see "Long-lived modes: ACP and the SDK runtime" below), from its first message until the chat ends. The client is
`src/copilotRuntime.ts`: a small hand-written JSON-RPC 2.0 client with `Content-Length` framing, as `vscode-jsonrpc`
frames it. No npm SDK, no `koffi`, no copy of the protocol types. The turn logic stays in `src/copilotChat.ts`, which
reads the runtime's `session.event` records with the same `handleRecord` it uses for a per-message turn's stdout, so
streaming, the queue, the model and effort pickers, new sessions (SA-336) and the live-to-log handover by record id
work unchanged.

**Checked 2026-12-09 with Copilot CLI 1.0.123 on Windows**, two premium requests, a throwaway folder and sessions, and
the `~/.copilot/logs/process-*.log` files the runs wrote, all deleted afterwards:

- **Handshake.** `connect` answers `{ protocolVersion: 4, version: "1.0.123" }`, 2 to 11 s after the spawn on a first
  start. `TESTED_PROTOCOL_VERSIONS` is `[4]` (CLI 1.0.116 to 1.0.123). Any other version, a `connect` that fails (an
  older runtime with no `connect` is asked `ping`), no answer within 60 s, or an exit before the answer makes the chat
  fall back to one process per message (below) for the rest of the tab's life, with one info notice in the tab saying
  why. A `copilot` that cannot be spawned at all (ENOENT) fails the turn as before: the fallback would not help.
- **Resume.** `session.resume` of a session made in prompt mode works, with no replay of old records. Its reply has
  `modelState { modelId, reasoningEffort }`, which is the model the tab's pick is compared with. A resume failed once
  with a transient `SDK session authentication failed` (-32603); the retry worked. A failed resume is a failed turn:
  the message goes back to the box and the next message tries again.
- **New session.** `session.create` with a fresh id, and the turn's model and effort (`model`, `inference.reasoningEffort`).
  The tab binds to it once a `user.message` shows it took the message. One that never took a message is detached and
  not reused, as a per-message first turn that failed leaves nothing (SA-357).
- **Model and effort.** `session.model.switchTo { modelId, reasoningEffort? }` before the send, only when the pick
  differs from what the session is on; Default changes nothing. A refused model: `session.send` returns a messageId,
  then no `user.message`, a `session.error`, `assistant.idle` and `session.idle`; the turn fails and the message goes
  back, as in prompt mode. Auto with an effort level is applied with `reasoningEffort: null`, not refused, so the
  runtime never produces prompt mode's refused-effort error (the e2e `copilot-effort-refused` runs in the fallback).
  So the chat does not send a level to a session that runs on Auto (Default picked, the resume's `modelState` on Auto,
  or a new session's `session.create` reply on Auto): the turn runs with none, the effort picker goes back to Default,
  and an info notice says why (`dropEffortOnAuto`, e2e `copilot-effort-on-auto`). Picking Auto itself already sends
  none. A new session created with no model whose reply names no model is not caught: its level goes with it.
- **Turn end** is the main agent's `assistant.idle` (`aborted: true` after Stop), not `session.idle`, which waits for
  everything in the background too. See "Background work and Copilot's own turns".
- **Permissions.** The session is opened with `permissions: { request: true }`, and the runtime asks about every tool call
  with a `permission.requested` event, **reads included**, even of a file in the session's folder (prompt mode allows those
  by rule). The chat answers with `session.permissions.handlePendingPermissionRequest` by the mode it is in at that moment
  (`permissionAnswer`). In Ask me, the default, it approves reads inside the folder and shows a card for everything else
  (see "Approval cards"). Assisted does the same, but lets Copilot CLI's judge answer first (see "Assisted"). In the other
  three: reads inside the folder always; writes inside the folder in Allow edits and
  Allow all tools; shell commands whose `possiblePaths` are all inside the folder, MCP, custom tools and memory in Allow all
  tools. A hook's question is a card in Allow all tools (SA-888), as in Ask me, and declined in the other two. URLs,
  extensions, unknown kinds and anything else with `managedApprovalRequired` are declined in all three, and so is a request
  to leave the sandbox, whatever its kind (see "The sandbox"). A mode change therefore applies to the next request, even
  mid-turn.
- **Declining.** Answering `{ kind: "reject" }` with no `feedback` **aborts the whole turn** (the tool's error code
  `rejected`, then an `abort` record and `session.idle` with `aborted: true`). Answering `{ kind: "user-not-available"
  }` is logged as `denied-no-approval-rule-and-could-not-request-from-user` with error code `denied`, and the model
  carries on, exactly as prompt mode declines. So a mode only ever declines with `user-not-available`, and only Stop
  sends a bare `reject`.
- **Stop.** `session.abort { sessionId }` ended a running turn in under 0.5 s with `assistant.idle { aborted: true }`. The
  commands it runs are ended just before (see "Background work and Copilot's own turns").
  Aborted before the `user.message`, the message is dropped and never runs, so the chat puts it back in the box. If the
  turn has not ended `ABORT_WAIT_MS` (3 s) after the abort, the runtime's process tree is killed, and the next message
  starts a new runtime. Stop while the runtime is still starting kills it at once (nothing was sent). Stop after the
  start but before `session.send` (the resume, create or model switch still waiting for its answer) sends no abort:
  the turn ends with the message back in the box once that answer comes, and the runtime is killed if the turn has not
  ended `ABORT_WAIT_MS` later, so a request that never answers cannot hold up Stop It Now, End chat or window close.
- **Close.** What runs in the background is stopped first (below). Then `session.detach` (Copilot CLI writes the log's
  `session.shutdown`) and `runtime.shutdown`: exit code 0 within 0.3 s. The chat closes the runtime's stdin after `runtime.shutdown` too (not checked whether the real CLI
  exits on that alone; the stand-in does). One that has not exited `RUNTIME_CLOSE_MS` (3 s) later is killed. Ending the chat (End chat, closing
  the tab, window close) shuts the runtime down once no turn runs; a turn still running is let finish or stopped just
  as a per-message turn would be, and Stop It Now (Resume, Continue in terminal while replying) aborts it first.
  `test/copilotRuntime.test.js` checks that each of these leaves no runtime process.
- **Holding the session.** The runtime holds the session (its `inuse.<pid>.lock`) between turns, as a Claude Code
  chat's process does, so `CopilotChat.active` is true while it is up and Continue in terminal and Resume end the chat
  first, asking when something runs in the background. Rename Session ends an idle chat first too, asks the same, and
  refuses while a reply runs (SA-407, see "Rename" below). The
  e2e stand-in's runtime writes the same lock while it holds a session.
- `models.list` answered "Not authenticated" right after `connect` (SA-393's concern; the chat does not use it).
- **A broken stream never ends the chat.** `FrameReader` looks for `Content-Length:` anywhere in a header block, so
  text before a header (a stray line on stdout) is skipped. A body that is not JSON (a wrong length) is dropped, and
  reading starts again at the next `Content-Length:` after its header. Each is logged. Chunks are joined once a frame's
  body is all there, not on every chunk.
- **Paths in permission requests** are compared with the session's folder as given: a path starting `~` or holding a
  `%VAR%` counts as outside, and links and junctions are not resolved.

The e2e stand-in (`test/e2e/stand-in-copilot.mjs`) speaks this protocol when started with `--headless`.
`COPILOT_HOME/e2e-runtime-protocol.txt` sets the version it reports, so `copilot-runtime-fallback` can force the fallback.
It says a session's folder is trusted, unless `COPILOT_HOME/e2e-folder-untrusted.txt` exists (docs/dev/e2e.md, "The stand-in
copilot").

### Background work and Copilot's own turns (SA-781)

Seen with 1.0.123 on Windows and a stand-in model, most cases once; 1.0.129 gave the same in the script below. 1.0.116,
1.0.117 and 1.0.122 ended a turn the same way and have the same calls. macOS and Linux were not tried. `scripts/check-copilot-background.mjs` repeats the main cases
through `CopilotChat`.

A command goes on in the background when it outlives its `initial_wait` or is started with `mode: "async"`. It is
**attached** to Copilot CLI's process, or **detached** (`detach: true`), which the model tends to pick for a server.

**The turn's end** (`onMainIdle`, `onSessionIdle`)

| Case | Seen |
|---|---|
| Reply done, an attached command or a subagent still running | `assistant.idle`, and `session.idle` only once that has ended |
| A message sent then | `user.message` in about 40 ms, a reply and an `assistant.idle` of its own; the command goes on |
| A turn that fails before the message is taken | `session.error`, `assistant.idle`, `session.idle`, no `user.message` |
| A message sent just as Copilot goes on by itself | `user.message` with `delivery: "queued"` after that reply, and one `assistant.idle` for both |

- The answer to `session.send` comes before any record of its turn, so an `assistant.idle` before it is an earlier turn's.
  One after it, with nothing taken and no error, waits `TAKEN_WAIT_MS` for the message to be taken after all. Then the
  chat asks for the message back, as below. A message late by itself was not seen.
- `session.idle` can come during a later turn, and its `aborted` can be about an earlier one. It ends a turn only in a
  runtime that has not sent an `assistant.idle` yet, or after an error.
- `session.send` takes a `clientTurnId`, which comes back with the turn. The chat does not use it.
- A subagent's own records have an `agentId`. Its brief is a `user.message` that can come between `session.send` and the
  user's own message, so only the user's counts as taken (`isUserMessageRecord`), or a message lost to Stop would not come
  back to the box.

**Taking a message back** (`withdrawMessage`, `endIfOver`). A message that was sent and not taken goes back to the box only
once it is known that it won't run, or it could run and be in the box as well. The chat asks with
`session.queue.withdrawMessage { sessionId, messageId, expectedPrompt }` (the id is `session.send`'s answer), at Stop and
when it was not taken in time. Seen with 1.0.123 and 1.0.129:

| When it is asked | `removed` | Seen besides |
|---|---|---|
| Still in the queue, also behind a reply | `true` | nothing; a reply that runs goes on |
| Taken, and the model has not begun to answer | `true`, mostly with `interrupted: true` | that turn ends with `assistant.idle { aborted: true }`, before or after the answer, and the message leaves the log again (`session.snapshot_rewind`), also when its `user.message` came already |
| The model has begun to answer, or has finished | `false` | nothing |
| After a `session.abort` | mostly `false` | the abort had dropped it |

- A command in the background goes on each time.
- So it is asked before the abort: after one, `false` no longer means that the message was taken. Until the answer is there,
  no idle ends the turn, since the message can be given back after its record and its idle.
- `session.abort` with nothing running is answered, but no idle follows. So its answer ends a stopped turn whose message was
  not taken.
- With no answer in `WITHDRAW_WAIT_MS`, Stop goes by the abort. Otherwise the turn ends, the tab says that the message may have
  been sent, and it comes back only if Copilot CLI gives it back later or exits without having taken it.

**Own turns** (`beginOwnTurn`). When a command or subagent ends while the main agent is idle, Copilot goes on with nothing
typed: a `system.notification` (`kind.type` `shell_completed` or `agent_idle`), a few ms later an `assistant.message` that
reads the result, then a reply and `assistant.idle`. The first of the main agent's records after the notification starts a
turn in the tab: busy, with Stop, and messages wait for it. The notification alone starts none, since nothing may follow it.
Such a turn sets no model or effort and gives no message back. If its end never came, Stop frees the tab (an abort is
answered at once, or the runtime is killed after `ABORT_WAIT_MS`), and the chat bar says why a message waits. Its requests
have `initiator: "agent"`: no premium request, but credits. They count for the prompt before it, whose time stops at the
notification (`src/copilotCliParser.ts`).

**A background subagent's question** comes as `permission.requested` with its `agentId`, also after the reply. Its card stays
when a turn ends, and a message can be sent beside it. When the subagent is stopped, Copilot CLI sends
`permission.completed` with `result.kind: "cancelled"`, and an answer after that returns `success: false`.

**Stopping.** "Shell only" is a command whose shell ended while the program it ran went on, unless that wrote to the pipe
that broke. So a build that prints often stops, and a quiet server does not.

| Call | Attached command | Background subagent | Detached command |
|---|---|---|---|
| `session.abort` during a reply | shell only, also for the command the reply waits for | stopped | goes on |
| `session.abort` with the main agent idle, or before the message is taken | goes on | stopped | goes on |
| `session.tasks.cancel { sessionId, id }` | shell only | stopped | stopped, but `cancelled: false` and goes on once a reply was aborted |
| `session.detach` and `runtime.shutdown` | shell only | not checked | goes on |
| Our kill of Copilot CLI's process tree on Windows | stopped | not checked | stopped |
| Copilot CLI crashes, or its stdin closes | shell only | not checked | goes on |
| Our kill of the command's process tree, then `session.tasks.cancel` | stopped, `cancelled: true`, no own turn after it | has no process | stopped |

- So the commands' process trees are ended here, **before** the call that ends their shells (`endCommands`,
  `killCommandTrees`): after it nothing says which processes were theirs. The ids are the shells' `pid`s in a
  `session.tasks.list` read at that moment, and only of tasks it has as running.
- **Stop** ends the commands that are not detached, the one the reply waits for too (listed with `executionMode: "sync"`), and
  then aborts, `TREES_STOP_MS` later at the latest, or `TREES_KILL_MS` once the ending of the processes has begun. A busy
  computer once took longer than the first for its `taskkill`: the abort ended the shell, and what it ran went on. Delaying
  `taskkill` by 2 s gives the same. A message not taken yet is asked for back first, and with no attached command known to
  run the abort goes out right after. What is left that is not detached is cancelled once the turn has ended (`stopAttached`). Stop isn't offered while
  only background work runs.
- **Ending the chat** (End chat, closing the tab, Continue in terminal, Resume, Rename, window close) stops everything
  first, detached too, since after the process has gone Copilot CLI no longer lists a detached command and nothing here can find
  it. That step has `TASKS_STOP_MS`, longer while processes are being ended as for Stop, and then the normal close follows with its own time.
- **The window closing** has 5 s: then VS Code ends the extension host (read in its code), and nothing kills a runtime that
  hangs. So ending the commands has less time (`TASKS_STOP_CLOSING_MS`, `TREES_STOP_CLOSING_MS`), and a runtime still there
  after `CLOSING_KILL_MS` is killed, whatever step it is at.
- **A detached command's process id** is only used while it is surely the command's. Copilot CLI lists such a command as running
  for about 5 s after its process has ended (seen), when the id is free for another program. So the chat looks every
  `DETACHED_LOOK_MS` whether the id is taken (`watchDetached`, `process.kill(pid, 0)`). Once it was free, or if it was never
  looked at, nothing is ended by it, Copilot CLI is not asked to either, and the tab and a message name the command as
  maybe still running. Windows gave a free id out again after some 900 process starts (seen once), so not between two
  looks. Comparing start times takes a PowerShell on Windows: 1.0 to 2.2 s on a busy computer.
- **When Stop ends the runtime itself**, since the abort got no answer, Windows takes the whole process tree, a detached server
  too. The tab names it. On macOS and Linux it goes on, and the tab says that it may.
- **What runs** is `session.tasks.list`, read when a turn ends and on `session.background_tasks_changed` (several come at
  once). Only `status: "running"` counts: a task that ended stays listed, a finished subagent as `idle`. A `sync` one is not
  shown as running in the background.
- **After a crash** the tab names what may still run, from the last list: any command, a detached one with its process id. The
  id of another one is of its shell, which has ended. It never kills by that id, which may be another program's by then.

### The session's permission mode (SA-795)

A Copilot CLI session has a permission mode of its own: `manual` (Manual Approval), `assisted` or `allow-all`. In
`allow-all` the runtime asks the chat about no tool call, and in `assisted` a request comes with a model's advice on it. The
permission button answers plain requests, so `followModeButton` has the session in `manual` before **every** message, new
sessions included (or in `assisted` while that is picked, see "Assisted"):

1. `session.permissions.getMode { sessionId }`. On `manual`, done. On `assisted` with Assisted picked, done too.
2. On anything else, or no answer: `session.permissions.clearResumeEscalation { sessionId }`, then `getMode` again.
3. Still not `manual`: the message is not sent. It goes back to the box and the tab says why. The next one tries again.

It comes after `session.create` or `session.resume` and before the sandbox and the folder's trust, whose question can stay
open for minutes and whose options start the repository's servers and hooks. Each request has `MODE_WAIT_MS` (5 s). Stop
during it sends the message back with no error. The tab notes a mode other than `manual` once per chat. The note names no
mode when the first `getMode` gave none and the session was `manual` once cleared.

**What a resume brings back** (1.0.123):

| Done before | Mode on resume |
|---|---|
| `/allow-all` or `/permissions` in the terminal, `copilot --allow-all`, `session.permissions.setMode` | that mode |
| `--allow-all-tools`, `COPILOT_ALLOW_ALL`, `defaultPermissionMode` | `manual` |

The log's record is `session.permissions_changed`, with `allowAllPermissionMode` at `on` (`allow-all`), `auto` (`assisted`)
or `off`, unlike the `mode` that the type file names.

**The clearing call:**
- It writes no record, so a resume in the terminal has the session's own mode again. `permissions.mode` on
  `session.resume` sets the mode too, but writes a record, and the terminal would lose its own.
- It holds for the session as it is open. A detach and a resume in the same process bring the mode back.
- The mode stays `manual` after trusting the folder, `session.options.update` and `session.model.switchTo`.
- `getMode` took 0.7 ms and the call 2.2 ms. 1.0.116, 1.0.117 and 1.0.122 have both.

**What it leaves,** and the runtime doesn't ask about: approvals saved for the repository (`permissions-config.json`), and
what the terminal's path prompts allowed for the session, which comes back with a resume
(`session.permission_grants_recorded`). It leaves the agent mode and the sandbox alone too (see "The sandbox").

A saved approval for writes covers the session's folder and the Temp folder, which Copilot CLI counts as inside. Seen in
1.0.123, with "don't ask again for file operations when in this repo" answered in the terminal, there on a file outside
both, and the same in **Read only** and **Allow all tools**:

| Write to | The same session, resumed | A new session |
|---|---|---|
| a file in the folder, or in Temp | runs, not asked about | runs, not asked about |
| the file outside that the answer was given on, or another | declined | declined |
| a file outside whose path the terminal was told to remember for the session | runs, not asked about | declined |

The terminal asks about the path of a file outside before it asks about the edit, and does so again for the next one.

**A process per message** needs none of this: prompt mode makes the same call itself.

**Not checked:** a session with a schedule (`/every`) or extensions, between its resume and the call.

`node scripts/check-copilot-permissions.mjs` goes through the button's modes against a real `copilot`, with a stand-in model,
for a session in each of the three modes, or for one made by hand in a scratch home (`--session`). It costs nothing. Run it
when a new Copilot CLI is out: one that renames `manual` would keep every message from being sent.

### The sandbox (SA-743)

Copilot CLI has a sandbox for commands, off by default: `sandbox` in `COPILOT_HOME/settings.json`, set with `/sandbox` in the
terminal. A runtime session has the sandbox its client passes, and it isn't in the session's log. So the chat reads the user's
setting before **every** message and passes it on. The rules are in `src/copilotSandbox.ts`; `openRuntimeSession`,
`wantedSandbox` and `followSandbox` use them.

1. `user.settings.get {}`, which reads the file again on each call. When the setting can't be told, the message isn't sent
   and no session is opened.
2. When it is on, `session.create` and `session.resume` pass `permissions.sandbox` and `sandboxSource: "user_enabled"`. When it
   is off they pass nothing.
3. After the mode check, a setting that differs from what the open session has goes on with `session.options.update
   { permissions: { sandbox, sandboxSource } }`. `user_disabled` is passed only for a setting read as off. An update that fails
   sends the message back, and the next message passes the setting on again.
4. `session.sandbox.getState { sessionId }`: when the sandbox should be on and `config.enabled` isn't `true`, the message goes
   back. On with the user's setting off is an organization's policy, and the tab says so.
5. `sandbox.getHostSupport {}` when the tab is about to say that it's on. With `supported: false` the sandbox stays on, commands
   fail, and the tab says why.

This comes before the folder's trust, which can start the repository's servers and hooks. Each request has `SANDBOX_WAIT_MS`
(5 s). Stop during it sends the message back with no error. A running reply keeps the sandbox it began with.

**What to pass** is the reply's `default` with the user's `value` over it, level by level, lists replaced. Tried with a folder
granted, a folder in the repository denied and a host blocked (1.0.123):

| Passed | Granted folder | Denied folder | Asking to leave, git and gh sign-in |
|---|---|---|---|
| `default` with `value` over it | written | blocked | on, as in the terminal |
| `value` alone | written | blocked | off |
| the `sandbox.settings.applyDefaults` reply | blocked | written | on |

That reply has the rules under `filesystem` and `network`. `permissions.sandbox` wants them under `userPolicy`, and drops others
with no error. `sandbox: null` succeeds and changes nothing.

**A settings file Copilot CLI can't use** gives the defaults with `isDefault: true` and no warning, so the sandbox is off:
broken JSON, a wrong type in any key (`"enabled": "true"`, `"sandbox": true`, `"model": 5`). On that reply the chat reads the
file itself (`seemsOn`). If it seems to turn the sandbox on, or doesn't parse and has the word `sandbox` in it, the message goes
back and the tab names the file. Comments, a byte order mark and `Sandbox` in any case are fine for Copilot CLI and for this
check. A stored `"sandbox": {}` has `isDefault: false`.

**When a change waits.** The sandbox lets commands write in the session's folder, in the folders the user granted and, as a rule
(below), in the repository that holds the session's folder. When the settings file is in one of those (`canChangeSettings`), a
sandbox that is on stays as it is until the chat is started again, and the tab says so. Turning it on counts at once
everywhere. In a chat on the home folder a sandboxed command could change the file, and so could the `edit` tool.

From a subfolder of a repository, a `node` command wrote at the repository's root and in its other folders, in a trusted folder
and in one that isn't. It didn't where the repository held Copilot CLI's own folder: the home folder as the repository, or
`COPILOT_HOME` inside it. There the settings file couldn't be written from the subfolder either, and `canChangeSettings` counts
it all the same. With no repository the folder above was closed too. `create` and `Set-Content` at the root asked to leave the
sandbox everywhere (1.0.123 on Windows).

**Requests to leave** have `requestSandboxBypass: true`, and Copilot CLI's reason in `requestSandboxBypassReason`:

| Call | Asks |
|---|---|
| `create` or `view` outside, or in a denied folder in the repository | to leave, at once |
| `Set-Content` there | a plain request, then a second one to leave, with `requestSandboxPermissive` too |
| a detached command, whatever it does | to leave, at once |
| `node -e` that writes outside | plainly; the write is blocked, with no second request |

- `asksToLeave` counts either flag. With `requestSandboxPermissive`, a retry that is still blocked runs outside the sandbox
  with no other question, so its card says the same.
- Ask me shows a card with no Allow for this session, though the request can have `canOfferSessionApproval: true`. One approval
  covers one call.
- The other modes answer `user-not-available`, and so does picking one of them while the card waits. Nothing is written or read
  then. A shell command kept in this way ends as a success, so the tab's note is made with the answer (`noteKeptIn`).
- An approval saved in the terminal for the repository, or for a command, doesn't cover one: the request came all the same
  (1.0.123, for `create` outside and in a denied folder, and for a detached command).

**What leaves the sandbox as it is:** trusting the folder and its `session.options.update`, `clearResumeEscalation`, and
`/sandbox disable session` sent as a message. A subagent's commands run in it too. In a trusted folder, the repository's
`.github/copilot/settings.json` changed nothing about it.

**The agent vault's server** (SA-431) doesn't start in the sandbox, so the session has no vault tools: the server can't read its
own files in the extension's folder. With that folder under `readonlyPaths` it starts and reads the vault, and a write fails at
the vault's lock. With the vault under `readwritePaths` as well, or with `sandboxMcpServers: false`, it writes and commits. The
chat grants none of these by itself (1.0.123 on Windows, the server started by VS Code's own executable).

**A process per message** needs none of this. Prompt mode reads the setting itself, declines a request to leave, and has the
sandbox off, with no word, for a file it can't use. A change there counts from the next message everywhere.

**Checked 2026-12-30 with 1.0.123 on Windows**, throwaway homes and folders, a stand-in model on localhost. 1.0.116, 1.0.117
and 1.0.122 have the same setting, `getState`, updates and requests. **Not checked:** macOS and Linux, a computer that can't run
the sandbox, and a real organization's policy. **Not seen by the chat:** a sandbox turned on for one terminal session
(`--sandbox`, `/sandbox enable session`), which Copilot CLI doesn't save.

`node scripts/check-copilot-sandbox.mjs` runs the chat's own code against a real `copilot`, with a stand-in model: new and
resumed sessions, each mode, granted and denied folders, changes between messages, and a chat on the home folder. It costs
nothing. Run it when a new Copilot CLI is out: one that moves the setting would keep every message from being sent.

### Folder trust (SA-702, SA-691)

What a repository brings to a chat (its skills, custom agents, hooks and MCP servers, and the `lsp` tool) follows the
folders trusted in Copilot CLI (`trustedFolders` in `COPILOT_HOME/config.json`), or the user's answer when Copilot CLI
doesn't trust the folder. The options and the questions are in `src/copilotTrust.ts`; `openRuntimeSession` and
`followFolderTrust` use them.

1. `user.settings.get {}` for `skillDirectories`, `disabledSkills` and `ignoredSkillsLocations`: the runtime applies none
   of the three to a session by itself. The same reply has the sandbox, and with no answer no session is opened (see
   "The sandbox").
2. `session.create` and `session.resume` always pass the options of `sessionSetup`: `enableConfigDiscovery: false`,
   `hooks: { enableRepositoryHooks: false }`, `tools: { excludedTools: ['lsp'] }`, and the user's own folders as
   `skills.directories` and `agents.directories`. Those are `skills` and `agents` under `COPILOT_HOME`, else under
   `~/.copilot` with `~/.agents/skills`, plus `skillDirectories` and `COPILOT_SKILLS_DIRS`. An added folder that is in
   the repository holding the session's folder waits for step 6 (`inRepository`). The session stores none of these, so
   every open passes them.
   - The repository's root is the nearest folder up with a `.git` folder. A `.git` file (a submodule, a linked worktree)
     doesn't end the search, but its folder counts when nothing further up has one. With neither, it is the session's folder.
   - Both folders are compared as written and by their real paths, so a link hides neither. An added folder also waits when
     the root or a real path can't be read, or isn't within 2 s (`REAL_PATH_WAIT_MS`), as on a server that is away.
   - One added as a relative path always waits for step 6, wherever it leads: with it, the folder the chat is in decides
     what loads. On Windows a path with no drive (`\team`) counts as one.
   - A `COPILOT_HOME` with no drive (`\copilot-home`) is on the drive of the session's folder, for Copilot CLI and for
     the skill folder named here (`ownSkillFolders`), which has the drive as the paths of the session's skills do.
   - With a relative `COPILOT_HOME` neither folder is named, since the folder the chat is in decides where it leads. The
     session then has no skills, also once the folder is trusted (1.0.123).
   - A skill in the user's own skills folder that links into a repository counts as the user's own: the user made the link.
3. With `COPILOT_ALLOW_ALL` at exactly `true`, go to step 5 as if the user had answered Trust for This Session.
   `copilot help environment` gives folder trust to that value only; `1`, `yes`, `TRUE` and the like approve tools and
   nothing else. `isTrusted` answers false all the same.
4. `session.permissions.folderTrust.isTrusted { sessionId, path }` with the session's folder. It needs an open session.
   On `{ trusted: true }`, go to step 6. On `{ trusted: false }`, ask the user (below). Anything else (an error, a runtime
   without the method, no answer within `TRUST_WAIT_MS`, 5 s for each request) leaves the session as it was opened, asks
   nothing, and the tab says so.
5. `session.permissions.folderTrust.addTrusted` for Trust and Remember, which writes the folder to Copilot CLI's own list,
   or `addSessionTrusted` for Trust for This Session. **This comes before step 6:** updated first, the session's
   repository hooks stay off (seen). If `addTrusted` fails, `addSessionTrusted` is tried and the tab says so.
6. `session.options.update` with `TRUSTED_OPTIONS`: `enableConfigDiscovery: true`, `enableRepositoryHooks: true` and
   `excludedTools: []`.
7. `session.model.switchTo` if needed, then `session.send`.

**The question** is a modal with Don't Trust, Trust for This Session, Trust and Remember, and VS Code's own Cancel. Don't
Trust is first, so it has the keyboard when the dialog opens. `TrustAnswers` keeps the answer for the window, by the
folder's real path as the disk spells it, so two folders whose names differ only by case are asked about separately. Chats
that ask while it is open share it, and later ones don't ask. Closing it is no answer, so that message runs as after
Don't Trust and the next one asks again. After Trust and Remember the window goes on trusting the folder without adding it
to the list again, so one the user takes off the list stays off it.

**While it is open:** Stop, and a runtime that exits, end the wait at once. The message goes back to the box, as with Stop
before the send (above). A dialog can't be closed from code, so it stays, and its answer counts for the next message.

**The `/` menu** leaves out what the session doesn't have. After any answer but a trusted one, `CopilotSkillCatalog` hides
the rows that need trust: those not known to be the user's own, plugins' included, and those of an added folder that are in
the repository, by the rule of step 2 (`skillsInRepository`). A list gives a skill's path but not the entry it came from, so
one of an added folder must also be in one of the `skills.directories` the session was opened with (`onFolderTrust` passes
them on). A relative entry's skill is in none of them, and neither is one listed with a relative path, as `skill list` does
for a relative `COPILOT_SKILLS_DIRS` (1.0.123). `skillsInRepository` looks at each skill's real path, so a skill linked
from the repository into an added folder outside it is hidden, though it loads. This also holds for a list read again with
`skill list`, which reads the project's skills whatever the trust.

**A folder trusted, or no longer trusted, while its tab is open:** nothing changes for the session the runtime has open.
It is settled once per opened session. The runtime also keeps its own answer: it was the same 40 s after a change, and for a
second session in the same process, and in one run a change showed only later. So a change is sure to apply from the chat's
next runtime process: after End chat, Continue in terminal, closing the tab or a window reload.

**What it doesn't cover:**
- Skills and agents from the user's plugins load with step 6 only: there is no option that names them.
- A chat that runs a process per message has no session to set up. Copilot CLI's own rules apply there.
- Trusted part way through a session, the repository's `sessionStart` hook doesn't run: that session has started.

**Checked 2026-12-29 with 1.0.123 on Windows**, throwaway repos and homes, and a stand-in model on localhost, for new and
resumed sessions:

| | As opened | After steps 5 and 6 |
|---|---|---|
| The user's skills and agents | loaded (`source: "custom"`) | loaded (`personal-copilot`) |
| The repository's, in `.github` and `.claude` | "not found" | loaded, and the skill ran |
| Hooks in `.github/hooks` and `.claude/settings.json` | none ran | ran |
| The user's own hooks (`COPILOT_HOME/hooks`) | none ran | ran |
| The repository's `.mcp.json` | not started | connected |
| `lsp` | not offered | offered |

GitHub's own MCP server, `AGENTS.md`, the user's instructions and the user's MCP servers are there either way. In four turns
on `gpt-6-luna` (SA-702) all five of the repository's hooks tried ran in a trusted folder, `sessionStart` too, since the
runtime starts it at the first send. Both `add` calls can be repeated: the list keeps one entry. `isTrusted` took 1 to
31 ms, the update 24 to 112 ms and the settings about 5 ms.

`node scripts/check-copilot-trust.mjs` runs the chat's own code against a real `copilot`, for each answer, for new and
resumed sessions and for skill folders the user added, with a stand-in model. It costs nothing. Run it when a new Copilot CLI is out.

### Approval cards (SA-390)

In Ask me and Assisted a `permission.requested` the mode does not answer itself becomes a card in the tab, the same card Claude Code's
requests use (`PermissionPiece` with `copilot` set; its body is `src/copilotCard.ts`). A kind or a shape not known there
shows as JSON, so nothing is approved unseen. The request shapes below come from the type files of the installed
1.0.123 (1.0.116 has `fileEdits` and `approvedInteractively` too). "Seen" marks what 1.0.123 did with real requests, on
Windows: edits of an existing file (`test/fixtures/copilot-runtime/edit-rejected.json`) and shell commands.

- **Answers.** Allow is `approve-once` with `approvedInteractively: true`. Deny is `reject` with a fixed feedback
  (`COPILOT_DENY_FEEDBACK`), Deny with note is `reject` with the note. The model gets it as "The user rejected this tool
  call. User feedback: …", and **the turn goes on**: one turn went on after each of four rejections (seen). With no
  feedback the turn ends (seen, SA-395). A `hook` request is answered `approved` or `denied-interactively-by-user`, as
  the CLI's own terminal does (`wireAnswer`). 1.0.123 takes both for a hook's request, and the note reaches the model (seen).
  For a shell request it refuses `denied-interactively-by-user` as an unknown variant (seen; it takes `approve-once`,
  `approve-for-session`, `approve-for-location`, `reject`, `user-not-available` and `approved`).
- **Allow for this session** is kept by the chat as keys (`sessionApproval`: `write`, `shell:<identifier>`,
  `mcp:<server>/<tool>`, …), not sent as `approve-for-session`: the runtime would keep that until it exits, past a mode
  change. Write and shell requests need `canOfferSessionApproval: true`; the other kinds have no such field. Never
  offered for a path outside the folder, a redirection, a URL, a shell `warning`, a sandbox bypass or
  `managedApprovalRequired`, nor when not every path is known: a write whose files neither `fileEdits` nor the diff's
  headers list, or a command with no `possiblePaths` list. An identifier has the subcommand for some programs
  (`git status`) and is the program alone for others (`node`, `Set-Content`; seen), so allowing `node` covers whatever it
  is given to run. The folder is only checked against the `possiblePaths` Copilot CLI finds in the command.
- **View diff** uses `fileEdits` (`{ before?: { path, content }, after?: { path, content } }` each: one side missing for a
  new or deleted file, two paths for a move). An edit of an existing file sends both sides (seen). With none, or one of a
  shape not known, there is no View diff, except of a new file whose `newFileContents` is there and which is the only
  file named. There is none either when the diff names a file that `fileEdits` lacks, or names one in a way not
  understood: the button could show fewer files than the write changes.
- **The paths of a write.** `fileName` is one path of possibly several, so the folder check and the card use every path
  (`writeTargets`): `fileName`, both sides of each `fileEdits` entry, and the diff's headers (`src/diffPaths.ts`).
  Copilot CLI leaves `fileEdits` out when it has no complete text (a file that is not UTF-8, say), and then only the
  headers name a second file or where a moved one comes from. 1.0.123's own diff starts with a blank line, has the whole
  path behind `a/` and `b/` with forward slashes (`a/C:/…`), and says `index 0000000..0000000 100644` (seen); a new file
  has `create file mode`, `--- a/dev/null` and, between `+++ b/…` and the hunk, the line `copilot:whole-file-v1` (seen,
  with `fileEdits` and `newFileContents`). The other forms git writes are read too. On macOS and Linux `a/etc/x` may be
  `/etc/x` or `etc/x` in the session's folder: `placePaths` tells them apart by the paths the request itself names,
  and where it can't, the path counts as not understood. How Copilot CLI spells a file on a network share or in WSL
  (`\\server\share\…`, `\\wsl.localhost\…`) has not been seen. `placePaths` reads it with either kind of slash, and with one
  or both of its first slashes lost behind `a/` when the diff spells a file the request names that way. Any other path
  short of those slashes may be on another share, so it counts as not understood. When a file is named in a way not
  understood, Allow edits and Allow all tools decline the write, and its card says so and shows what was sent. A hunk
  whose line counts are too large can hide the next file's `---` and `+++` lines from this check; the card still shows them,
  with no Allow for this session.
- **Inside the folder** (`isInFolder`) ignores case on a drive or a network share, but not below the distribution's name in
  `\\wsl.localhost\…` or `\\wsl$\…`, where `Proj` and `proj` are two folders. `/mnt/c/…` in such a path keeps its case
  too, and the two host names do not match each other: either may decline a file that is inside, never approve one that
  is not. A drive letter mapped to WSL looks like any other drive, so there case is still ignored.
- **Who answered** (SA-880) goes with it as `decisionContext` (`DECISION_CONTEXT`): Deny and Deny with note are labelled as a
  person's, the judge's yes as the judge's, and anything the chat answers by itself has no label. **Allow has none either**,
  see "Assisted".
- **Closing a card.** A mode picked while it waits answers it by that mode, but Ask me and Assisted leave it. Stop sends `session.abort`, then a bare
  `reject`, also for a request that comes after it, in every mode. End chat rejects it with `ENDED_DENY_MESSAGE`, so the
  running turn can finish; a request after that is declined with `user-not-available`. A `permission.completed` for a waiting card closes it as
  answered elsewhere, or as no longer needed when its `result.kind` is `cancelled`. The end of a turn closes the main
  agent's cards only.
- **In the log** a call rejected with feedback is a `tool.execution_complete` with `error.code: "denied"`, the same code a
  call no rule allows has, so only its text ("The user rejected this tool call. …") tells them apart (seen). A bare
  `reject` has the code `rejected` (seen). The transcript reads both as declined by the user, with the note
  (`copilotDenial`).

Answers for a request id the runtime does not know all return `{ success: false }`, whatever their shape, so a probe
without a real request cannot show which shapes it accepts.

### Questions (SA-746)

Copilot CLI's `ask_user` tool is there only for a client that says it can ask. `session.create` and `session.resume` get
`requestElicitation: true, askUserVariant: "elicitation"` (`ASKS_USER` in `src/copilotQuestions.ts`), the form version,
which its terminal uses. The form becomes the question card Claude Code's AskUserQuestion has (`PermissionPiece.questions`).
Seen with 1.0.129, and the same answers and endings with 1.0.116 and 1.0.123, on Windows.

- **Not the simple version** (`interaction.requestUserInput: true`: one question, plain choices). With it the runtime also
  sends the client a `userInput.request`. `CopilotRuntime` turns such requests down, and that ends the question with an error.
- **Experimental.** The SDK's types mark `askUserVariant` so, and GitHub's docs don't have it. When the runtime answers the
  create or resume with an error, `openAsking` asks once more without the options, whatever the error says, and logs it.
  Copilot then asks in plain text. 1.0.129 refuses an unknown variant with -32602.
- **The request** is `elicitation.requested` (`requestId`, `message`, `requestedSchema`, `toolCallId`), not kept in the log.
  The runtime drops the schema's `required` and limits. A field is a choice (`enum` with `enumNames`, or `oneOf`), check boxes
  (`array`), yes or no, a number or text; one of another type is shown as a text box.
- **The answer** is `session.ui.handlePendingElicitation` with `accept` and the `content`. Fields can be left out, and text is
  taken for any field, so each question can be skipped and a choice can have an answer of the user's own. An `accept` is
  always the user's own Send answers, so it alone is labelled as a person's (`decisionContext`, SA-880).
- **Skip** of the whole card is `cancel`. The model gets "User cancelled the request." and may end its turn, as it did in the
  one real turn that was skipped. `decline` says that nobody is available, and to work on alone.
- **How a card ends.** Stop sends only `session.abort`, which closes the form: a `cancel` before it could let the model go on.
  End chat, a closed tab and the end of the turn send `decline`. A permission mode picked meanwhile leaves the card
  waiting. An `elicitation.completed` for a waiting card closes it.
- **Not carded:** an MCP server's own question (`elicitationSource`), one that opens a web page (`mode: "url"`), and one from
  a subagent, which has no `ask_user`. They get `decline`. A form with no fields gets `cancel`.
- **`"askUser": false`** in Copilot CLI's
  [settings](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference) takes the tool away,
  whatever the client asks for.
- **In the log** the form is the call's `arguments`. The answers are the `<title>: <label>` lines of the result's
  `detailedContent`, after "User responded:"; it is missing when it would equal `content`. After Stop there is no result.
  `loggedCopilotAsk` and `answerCopilotAsk` read these, and the simple version's (`question`, `choices`; "User selected: …").
  An answer of several lines is cut where one of them starts as a field's line does.

With a process per message there is no `ask_user`, so no card.

`node scripts/check-copilot-questions.mjs` goes through all of this against a real `copilot`, with a stand-in model: each
permission mode, Skip, Stop, End chat, a session opened again, the log, and `askUser: false`. `--real <model>` runs one short
turn with a real model instead.

### Assisted (SA-880)

Copilot CLI's `assisted` mode has a model, the judge, look at each permission request. GitHub describes it in
[Allowing safe commands](https://docs.github.com/en/copilot/concepts/customizations/allowing-safe-commands) and, for a run with
nobody there, in [Autopilot](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/use-autopilot-mode). They say
1.0.104 or later; a chat needs **1.0.129**, the first whose requests carry `approvalPolicy`. What follows was seen with 1.0.129
on Windows, with a stand-in judge unless it says otherwise.

In a chat the runtime does nothing on the judge's word. It sends `permission.requested` as always, with the verdict
(`assistedApprovalAssessment`) and whether that may be used (`approvalPolicy.canAcceptAssistedApproval`):

| Case | Assessment | May be used |
|---|---|---|
| Yes | `completed`, `approve`, sometimes a `rationale` | **true** |
| No | `completed`, `requireApproval`, with the `rationale` | false |
| Unclear answer | `failed`, `parse_error` | false |
| Empty answer | `failed`, `empty_response`, after a second try | false |
| No answer | `failed`, `timeout`, after 45 s | false |
| Model error | `failed`, `model_error`, after 15 s of retries on a 500 | false |
| Leaving the sandbox | `excluded`, `sandbox-bypass`, judge not called | false |
| Policy wants a person | `excluded`, `managed-approval-required`, judge not called | false |
| Asked before Assisted was on | `not-run`, `inactive` | false |

- **What the chat does** (`answerPermission`): reads inside the folder and what Allow for this session covers are approved,
  whatever the judge says. Then `judgeAllows`: `canAcceptAssistedApproval` must be exactly `true`. Everything else is a card,
  with `judgeText` saying why.
- **`hostAutoApprovalAllowed` is not an approval.** It is `true` for a no as well.
- **A hook's question** (`kind: "hook"`) is judged too, and a yes to it comes as usable. It is a card all the same: whoever
  wrote the hook wants a person asked.
- **Only the button at that moment counts.** A yes that arrives after Ask me was picked is a card. Copilot CLI doesn't ask
  again about a card that waits, so picking Assisted leaves it.
- **Allow is not labelled as a person's.** With `decisionContext.source: "human_response"` on an approval, the runtime
  approves the same file edit (same path, same text) by itself from then on in Assisted, with no request, also when the judge
  says no or can't be reached. The other fields of the label make no difference. An edit with another text or path is asked
  about, and so was the same shell command. With no label, or the judge's, it asks each time. A labelled Deny has no such
  effect. The cost: the judge is shown an Allow as `unknown`.
- **Reads inside the folder** would each be a paid review. `session.permissions.configure { hostPolicyPreCheck: { enabled:
  true, policyRevision } }` has the runtime send the client a `hostPolicy.preCheck` request first. `preCheckAnswer` says
  `approve` to such a read, and `defer` to anything else. 1.0.116 and 1.0.123 take the call too.
- **Runs with no request:** commands Copilot CLI knows only read, such as `Get-Date`, as in `manual`.
- **A path outside** gives two requests for one call and one review. A no gives two cards (SA-696).
- **Cost.** Reviews are not in the session's usage records or total. GitHub says about 0.1 AI credits or less each. In one
  real turn they took 0.3 to 3.4 s.

**Turning it on and off** (`syncAssisted`, one change at a time):

- `session.permissions.setMode { mode: "assisted" }` is the last step before the message, or goes at once for a pick during a
  turn. Unlike the clearing call it writes `session.permissions_changed`, so the terminal has the session in Assisted too.
- Picking another mode, ending the chat or closing the tab sets `manual`, which writes a record. It has to be the first
  change: `setMode` writes nothing for a mode the session is in already, so clearing first would leave Assisted in the log.
- A session in Allow All in the terminal goes back to `manual` as well: something still running in the background could
  otherwise run unasked. The tab says so (`terminalModeLost`).
- A session in Assisted in the terminal is left in it, and only cleared on leaving, so nothing is written.
- When VS Code is killed the log keeps Assisted. So it does when Copilot CLI dies, or has to be killed, before `manual` is
  set. No process is started only to put it back: the next message does (`followModeButton`). Until then the chat says so once
  another mode is picked or it has ended (`stillAssisted`, SA-895). Continue in terminal and Resume say it in a message and
  keep the chat (`tellStillAssisted`): a new one would take the session's Assisted for the terminal's own.

**Where it can't be had:**

- Policy (`permissions.disableAssistedPermissionsMode`; the user's own `settings.json` doesn't count): `setMode` answers
  `success: false`. So the chat goes to Ask me and the tab says why, as when `getMode` doesn't say `assisted` afterwards.
- Before 1.0.129 there is no `approvalPolicy`: the first request is a card, in Ask me, and the tab says what it needs.
- With a process per message the chat goes to Read only, as from Ask me.

`defaultPermissionMode: "assisted"` does nothing for a chat.

`node scripts/check-copilot-permissions.mjs --assisted` goes through all of this against a real `copilot` with a stand-in judge,
but for leaving the sandbox, a request a policy keeps for a person, and versions before 1.0.129. It costs nothing.

**Not checked:** a no from the real judge, a real organization's policy, an MCP server's requests, whether an edit allowed in the
terminal runs again unasked here in Assisted, and macOS and Linux.

## One process per message (the fallback)

Before SA-395 every Chat here turn ran this way; now it is the fallback when the runtime cannot be used (above). Prompt
mode has no long-lived streaming input like Claude Code's stream-json mode, so each message runs:

```
copilot --resume=<session id> --output-format json --stream on [allowances]
```

in the session's folder, with the message written to its stdin and stdin then closed.

- **Piped stdin is the prompt.** With no `-p`, Copilot CLI reads the prompt from a piped stdin and runs it
  non-interactively, as `-p` would. The message never reaches a command line, so quotes, newlines, `%`, `$`,
  backticks, `^` and `|` arrive as typed (checked: the session log's `user.message` content was byte for byte the
  message), there is no Windows command-line length limit, and a `.cmd` shim run through cmd.exe has nothing to
  rewrite. (`-p <text>` works too when spawned without a shell, but not through a shim.)
- **Same session, same log.** Each run with `--resume=<id>` appends to `~/.copilot/session-state/<id>/events.jsonl`:
  a `session.resume`, the turn's records, and a `session.shutdown` at exit. Three runs in a row left one log with all
  three prompts, and the final `result` line names the same `sessionId` each time.
- **`=` forms.** `--resume=<id>` keeps the value in one argument; `--prompt=-x` showed values starting with `-` are
  accepted in that form.
- An unknown session id exits with code 1 and prints `Error: No session, task, or name matched '<id>'.` as plain text,
  not JSON.

## A new session (SA-336)

**New Session, Chat Here (GitHub Copilot CLI)** opens a tab with no session (a stand-in `copilot-cli:new-…` key) and
starts nothing until the first message. That message runs the same command with no `--resume`:

```
copilot --output-format json --stream on [allowances] [--model=<id>]
```

Checked against GitHub Copilot CLI 1.0.123 on Windows, 2026-12-08, in a throwaway folder, with two turns (2 premium
requests): the first as above with `--model=auto` and the prompt on stdin, the second with `--resume=<id>` of the id
the first named.

- **The first line names the session.** stdout began with `session.start`, whose `data.sessionId` was the new
  session's folder name under `session-state/`, and the log's own first record was the same `session.start`. It also
  had `selectedModel` (`auto`), `copilotVersion`, `startTime` and `context`. Then came `session.info`,
  `session.auto_mode_resolved`, `instruction.update` and `user.message`, as on a resume, and the `result` line at the
  end named the same `sessionId`.
- **The resume appended to it.** The second turn's stdout had `session.resume`, its `result` named the same id, its
  reply showed it had the first turn's context, and the log then held both `user.message` records. No second session
  folder was made.
- **A refused `--model` still makes a session** (SA-357, above): `session.start` with the refused model, then
  `session.error` and exit code 1, and no `user.message`.

So the chat (`CopilotChat`, with no `sessionId`) takes the id from `session.start`, or else from the `result` line,
checks it with `unsafeCopilotSessionId`, and binds it **only once the session has taken the message** (`user.message`
seen). From then on every turn passes `--resume=<id>`, and the tab takes the session from the model (`adopt`, as for
a new Claude Code session). A first turn refused before the message is taken binds nothing, and the next message
starts afresh: resuming that empty session would keep the refused model as its model and be refused again. The empty
session folder such a turn leaves is hidden like any session with no prompts or replies. An id that
fails `unsafeCopilotSessionId` is not taken; the tab says why, and the next message starts afresh too.

A first turn stopped with Stop can take the message late: its kill's exit goes unheard for `KILL_WAIT_MS`, the chat
stops waiting for it, and the process then prints `user.message` (more likely on macOS and Linux, where SIGTERM has a
grace period). If no later turn has started by then, the chat binds that turn's session as it would have on time
(`session.start`'s id, else its `result` line's, through the same check), so the next message resumes it rather than
starting a second session. The same holds for a stopped first turn that took the message in time but had not named
its session when the chat stopped waiting (no `session.start`): its `result` line, read late or at its exit, binds the
tab. Once a later turn has started, it started a session of its own, and the stopped one's is left alone.

The tab finds the new session among every loaded session, not only those the sidebar's source chips show, so it takes
the session even with the Copilot CLI chip off; the sidebar then just doesn't list it.

Left behind by the check: the session folder, the run's two `~/.copilot/logs/process-*.log` files and the throwaway
folder were deleted afterwards; `~/.copilot/session-store.db` (binary) may still list the session.

## The JSON output

`--output-format json` writes one JSON object per line: the session's own event records (the shapes `events.jsonl`
holds, with the **same `id`** for every record that is also logged) plus ephemeral ones marked `"ephemeral": true`
that the log does not keep. `--stream on` (the default) adds the deltas. What the chat uses:

| Record | Use |
|---|---|
| `user.message` | The message was taken; its `id` is the pending bubble's, so it leaves once the log has it. |
| `assistant.message_start`, `assistant.message_delta` (ephemeral) | The reply as it streams, by `data.messageId`. |
| `assistant.reasoning_delta` (ephemeral), `assistant.reasoning` | "Thinking…" while it streams. |
| `assistant.tool_call_delta` (ephemeral) | A tool call while its input streams, by `toolCallId`. |
| `assistant.message` | The finished text and `toolRequests`; its `id` is in the log. `arguments` is an object, or a string for a custom tool such as `apply_patch`. |
| `tool.execution_start`, `tool.execution_complete` | The call's state: `success`, or `error.code` `"denied"` when it needed approval. |
| `session.error` | Shown as an error. One that names the turn's `--model` as not available puts the model picker back (below). |
| `result` | Last line: `sessionId`, `exitCode`, and usage totals that are running totals for the session, not this turn. |

Everything else (`session.mcp_*`, `session.skills_loaded`, `model.call_*`, `session.usage_checkpoint`,
`assistant.idle`, ...) is skipped by the chat's view (the tab reads `session.skills_loaded` for its `/` menu, and the
agent-vault server's `session.mcp_server_status_changed` for Session details: see "The agent vault server" below), as is any type the chat does not know and any line that is not JSON. The usage the
log records is read from `events.jsonl` afterwards, as for any session (next section).

## Usage records (SA-340)

`src/copilotUsage.ts` reads a session's tokens and an estimated cost from three record types in `events.jsonl`.
`parseCopilotSession` gives the result as `info.usage` (a `UsageSummary` with `pricing: 'copilot'`), and
`parseCopilotTranscript` sets each typed prompt's `turn`. Checked on the eight local sessions (keys and numbers only)
from Copilot CLI 1.0.92, 1.0.93 and 1.0.122, with 1.0.123 on the PATH, against GitHub's models-and-pricing docs.

| Log | `session.usage_record` | `session.usage_checkpoint` | `session.shutdown` |
|---|---|---|---|
| 1.0.92 | none | yes | totals at the top level: `totalPremiumRequests`, `totalNanoAiu`, `tokenDetails`, `modelMetrics`, `currentModel`, `currentTokens` |
| started on 1.0.93, resumed later | yes, but none in the first segment | yes | the same, plus `accountingSnapshot` after the first segment |
| 1.0.122 | yes, the main agent's and subagents' | yes | the same, with `accountingSnapshot` |

**`session.usage_record`**, one per API request, under `data.usage`:

- `model`, `initiator` (`user`, `agent`, `sub-agent`), `interactionType` (`conversation-agent`, `conversation-subagent`).
  A subagent's request also has `agentId` on the record and its own `accounting.sourceSessionId`. Subagents have no
  `session-state` folder of their own, so nothing is counted in two sessions.
- `inputTokens` is the whole prompt, cache reads and writes included. Uncached input is `inputTokens - cacheReadTokens -
  cacheWriteTokens`, which equals the `input` row of `tokenDetails`. `outputTokens`, `reasoningTokens`.
- `copilotUsage.totalNanoAiu`: what the request cost in nano AI credits (1e9 per AI credit). GitHub prices an AI credit
  at $0.01, so dollars are `nanoAiu / 1e11`. `copilotUsage.tokenDetails[]` has one row per token type (`input`,
  `cache_read`, `cache_write`, `output`) with `tokenCount` and the rate (`costPerBatch` nanoAiu per `batchSize` tokens);
  the rows add up to `totalNanoAiu`. Two requests were checked against the published per-token rates and matched exactly.
- `cost` is the premium-request multiplier, not money: 1 on every request seen, the agent's and subagents' included.
  Premium requests are the sum of `cost` over `initiator: "user"` requests, which matches `totalPremiumRequests`.
- `maxPromptTokens`, the model's prompt limit (the Context tile's limit). `cacheExpiresAt`, about the send time plus
  the cache's lifetime; absent on a request that used no cache, and on the subagent requests seen.
- `reasoningEffort`, `duration`, `accounting { sourceSessionId, sequence, usageId }`.

The logged rate is not always what GitHub bills: one model was logged at its list rate while the docs gave a
promotional rate, and the docs' discounts for Auto and Fusion are not in the figure. So the figure is shown as
**Estimated cost**, with a note that plan allowances, promotional prices and discounts are not taken off.

**`session.usage_checkpoint`**: `totalNanoAiu` and `totalPremiumRequests`, running totals for the whole session across
resumes, and `modelCacheState[] { modelId, cacheExpiresAt, cacheTtlSeconds }` (1800 seconds on every log seen). On the
1.0.122 session the records' nanoAiu, subagents included, add up exactly to the last checkpoint. On the session started
on 1.0.93, the checkpoint is above the records by exactly the first segment's checkpoint.

**`session.shutdown`**: the same running totals, plus `tokenDetails { input, cache_read, cache_write, output }` and
`modelMetrics` per model (`requests { count, cost }`, `totalNanoAiu`). On 1.0.93 and later these grow across resumes.

How they are combined:

- Records are counted once, keyed by `accounting.sourceSessionId` and `sequence`, else `usageId`, else the record `id`.
  No record seen was repeated or carried `checkpoint: true`; the key is there in case one is.
- A checkpoint or shutdown total above what the records so far add up to is a stretch of the log with no records (a
  1.0.92 log, or a 1.0.93 first segment): the difference is added as a gap. Credits from the checkpoint or shutdown,
  tokens from the shutdown's `tokenDetails`, requests from `modelMetrics`. A gap's cost goes on the model the checkpoint
  names, or the one whose `modelMetrics` total is furthest above what it has counted, and shows as **Not split by type**
  in the breakdown. A total below what is counted adds nothing, so nothing counts twice.
- **Risk:** no 1.0.92 log on this machine was resumed, so it is not known whether a 1.0.92 shutdown's totals are for the
  session or for one segment. If they are per segment, a resumed 1.0.92 session undercounts (each later segment's total
  sits below what is already counted). It never double counts.
- **Order:** the gap fill assumes a checkpoint comes after the per-request records it totals, as in every log checked
  (on the 1.0.122 and 1.0.93 sessions, the records up to each checkpoint add up to it, less the first segment's gap). If
  a future CLI wrote the checkpoint first, the request it already includes would be added as a gap at the checkpoint and
  then again from its own record, so it would count twice.
- A log with no records, and totals of zero or none, has no usage: the session shows no figures rather than $0.
- Per prompt: the main agent's requests from a typed prompt to the next one, with the time from the prompt to the last
  main `assistant.message` or `assistant.turn_end`. Subagent requests are left out, as for Claude Code. A prompt whose
  requests fall in a gap gets no figure.
- Context: the last main request's `inputTokens` against its `maxPromptTokens`. Cache: the later of that request's
  `cacheExpiresAt` and the checkpoint's `modelCacheState` for its model, less the TTL, gives the last-request time.
- Not used: `aiCreditsStatus`, `currentTokens`, `systemTokens`, `conversationTokens`, `toolDefinitionsTokens`,
  `codeChanges`, `accountingSnapshot`, `promptCacheBreakState`.
- The chat's `result` line carries the session's running `usage.premiumRequests`; the chat does not read it for figures.

What a Copilot CLI session's usage does not change: the Claude API month spend (`monthly` is empty, and `monthSpend`
counts Claude Code sessions only), keep-warm (Claude Code only), the message box's handoff suggestion (`composerData`
reads context and cache for Claude Code sessions only), and the 1M model pick (`peakContext` is not set).

## What the search filters read from the log (SA-337)

`parseCopilotSession` (`src/copilotCliParser.ts`) fills the same facts the Claude Code parser does for `file:`,
`skill:` and `has:`, from `events.jsonl` (record shapes seen in Copilot CLI 1.0.117 logs):

- **Changed files.** A tool call (from `assistant.message` `toolRequests`, or a `tool.execution_start` not announced
  there) that `fileAccess` in `src/tools.ts` counts as a write or edit adds its `path`. `apply_patch` takes the patch
  itself as a string argument, so its files come from the `*** Add File:` / `*** Update File:` / `*** Delete File:` /
  `*** Move to:` lines (`patchFiles`). A `tool.execution_complete` that changed files lists them in
  `fileEdits: [{ path, kind }]`, which is added too. As in Claude Code, a failed or declined call's files are left out,
  and a call with no result yet counts (`FileCalls` in `src/tools.ts`, SA-715). A failed call's `fileEdits` still count:
  the schema (1.0.121) says they are the changes really made, "present on successful edits and on partial failures when
  earlier mutations were committed". No log with such a failure was seen. Session details and the handoff read the
  parsed transcript instead, through `changedFilesOf` in `src/tools.ts`, which has the same rule, each file once. `apply_patch` names its files from the session's
  folder, `fileEdits` in full, and a successful patch can have no `fileEdits` (1.0.93), so `parseCopilotTranscript`
  joins the two in `files` on the call. Which of a moved file's two paths `fileEdits` lists was not seen; both are kept.
- **Commits.** A shell call (`bash`, `powershell`) whose `command` runs `git commit`, counted when its
  `tool.execution_complete` has no `success: false` and no `error`.
- **Pull request.** A shell call running `gh pr create` that succeeded: the first `github.com/<owner>/<repo>/pull/<n>`
  address in its own output (`result.content`, then `result.detailedContent`) sets `prUrl`, `prNumber` and
  `prRepository`, so the card's badge and **Open Pull Request** work as they do for Claude Code's `pr-link` record. A
  failed call, or one with no address in its output, sets nothing. Session details lists every address found this way,
  a subagent's too (`pullRequests` of `parseCopilotTranscript`).
- **Skills.** A skill the session *used*, never one it only had available. See the next section for the records.

## Skill records (SA-354)

Checked on 2026-12-07 against GitHub Copilot CLI 1.0.122 on Windows 11, in a throwaway folder with one project skill
(`.github/skills/<name>/SKILL.md`), default model (`auto`), two prompts in one session (`-p`, then `--resume … -p`),
`--allow-all-tools`. The field lists below come from that log; the parts marked *schema only* come from the
`schemas/session-events.schema.json` and `copilot-sdk/generated/session-events.d.ts` shipped in the 1.0.121 package.

**What the log held, in order, for each use:**

1. `assistant.message` with a `toolRequests` entry `{ toolCallId, name: "skill", arguments: { skill: "<name>" } }`.
2. `tool.execution_start` `{ toolCallId, toolName: "skill", arguments: { skill }, turnId, model }`.
3. `tool.execution_complete` `{ toolCallId, success: true, result: { content: "Skill \"<name>\" loaded successfully. …" },
   toolTelemetry: { properties: { skillSource, found: "true", skillNameHash }, restrictedProperties: { skillName },
   metrics: { skillContentLength, … } }, … }`.
4. The first use in the session: `skill.invoked` `{ name, path, content, allowedTools, source, description, trigger,
   model, invokedAtTurn }`. `content` is the whole SKILL.md body. A later use of the same body: `skill.invoked_ref`,
   the same fields with `contentId: "sha256:…"` and `contentLength` in place of `content`. Neither carries a
   `toolCallId`.
5. `skill.context_delivered_ref` `{ interactionId, source: "skill-<name>", contentId, prefix, suffix }`: the wrapper
   text given to the model. Both uses in the probe gave the `_ref` form. *Schema only:* `skill.context_delivered`,
   the same record with the text inline. The schema says neither is an invocation.

**What was not in the log:** `session.skills_loaded`. The schema marks it `ephemeral: true`, "not persisted to the
session event log on disk"; it lists the resolved skills (`skills[]: { name, description, source, userInvocable,
enabled, … }`), so it is the *available* list and only shows on the `--output-format json` stream.

**`trigger`:** both uses in the probe were `agent-invoked`. In `-p` mode a prompt that starts with `/<skill>` is not a
slash command: `user.message.content` holds the text as typed and the model calls the `skill` tool. `user-invoked` (a
`/name` typed in the interactive CLI, which makes no tool call) was seen later in a real interactive session; see
"Typed skills" below. *Schema only:* `context-load` (a skill preloaded because a custom agent is configured with it)
and `checkpoint: true` on an event (a replayed copy). An event may carry `agentId` (a subagent's); the interactive
session had it on a subagent's records.

**What `parseCopilotSession` counts for `skill:`:**

- `skill.invoked` and `skill.invoked_ref`, by `data.name`, unless `trigger` is `context-load`: a skill preloaded for
  a custom agent was not chosen for the session's work. A missing `trigger` counts.
- A tool call named `skill`, by its `arguments.skill` only, once its `tool.execution_complete` has no
  `success: false`, no `error`, and no `toolTelemetry.properties.found` of `"false"`. Copilot CLIs before the
  `skill.invoked` record (1.0.117 logs had none) still match this way. The names go into one set, so a tool call and
  its `skill.invoked` are one use. A call with a blank `skill` counts nowhere, even with a `name` beside it (SA-376):
  no real log has a `skill` call that names its skill by `name` alone, so that shape needs a real log before either
  `skill:` or the details panel reads it.
- A plugin's skill (a record with a string `pluginName`) counts under the name a user types: `<plugin>:<skill>`, or
  just `<plugin>` when the skill has its plugin's name. A tool call's name for it (the short name, `<plugin>:<skill>`,
  or the record's own `name`, any letter case) is the same use and is not counted again. A record with no
  `pluginName`, or one that is not a string, counts by `name` as before. See the next section.
- *Unverified:* how a skill name that was not found is recorded. The probe never asked for a missing skill, and the
  1.0.122 skill tool runs in native code. `success: false` + `error` is assumed, and `found: "false"` (the probe's
  successful loads had `found: "true"`) is treated as a failure too. If the CLI reports a missing skill some other
  way, with `success: true`, that call still counts.
- Not `session.skills_loaded`, `skill.context_delivered` or `skill.context_delivered_ref`.

The details panel (`collectInsights` over `parseCopilotTranscript`) follows the same rule for `skill` tool calls
(SA-370): `parseCopilotTranscript` marks a `skill` call whose `found` is `"false"` (or `false`) as an error even with
`success: true`, and the panel lists only calls with a result that is not an error. Claude Code's `Skill` calls
follow it too, in the panel and for `skill:`.

Not seen: a real `context-load` record.

## Plugin skill records (SA-361)

Checked on 2026-12-08 against GitHub Copilot CLI 1.0.122 on Windows 11, in a throwaway folder with a local plugin
loaded with `--plugin-dir` (nothing installed). The plugin's `plugin.json` was `{ name, description, version,
skills: "skills" }`, with two skills under `skills/<folder>/SKILL.md`: one with its own name, and one with the
plugin's name. Model `auto`, two prompts in one session (`-p`, then `--resume … -p`), `--allow-all-tools`.

**What the log held**, per use, is the same five records as a project skill, with these differences:

- `skill.invoked`: `name` is the skill's **short** name (its frontmatter `name`), with no plugin prefix. `source` is
  `"plugin"`, and `pluginName` and `pluginVersion` (from `plugin.json`) sit beside it. `path` is the SKILL.md under
  the plugin folder.
- The `skill` tool call's argument is the short name too (`arguments: { skill: "<short>" }`). The skill list the model
  is shown (`<available_skills>` in the system message) gives plugin skills by their short names, so that is what it
  copies.
- `tool.execution_complete`: `toolTelemetry.properties.skillSource: "plugin"`, and
  `restrictedProperties: { skillName: "<short>", pluginName, pluginVersion }`.
- A skill with the plugin's name was logged the same way: `name` and the argument were both the plugin's name.

So in 1.0.122 the tool call and the record agree. The CLI's own code (the `/skills` dashboard in `cli-main.js`) still
allows a plugin skill's `name` or command name to carry the `<plugin>:` prefix, and matches a skill under any of its
name, its short name and `<plugin>:<short>`. The parser does the same, so a prefix on either side still counts once.
A user types a plugin skill as `/<plugin>:<skill>` (just `/<plugin>` when the skill has the plugin's name), and that
is the name `skill:` holds. Because `skill:` matches part of a name, `skill:<short>` and `skill:<plugin>` find it too.

The records carry no `toolCallId`, so the parser cannot pair a record with its tool call, and it drops a tool call's
name for the whole session, not per use. A non-plugin skill seen only as a tool call, with no record, is therefore
dropped when the same session recorded a plugin skill with that short name. In 1.0.122 every successful use writes a
record, so this does not happen there; a CLI that skips records would need a second look.

**The details panel (SA-373)** lists a skill under the `skill` call's `args.skill`, which for a plugin skill is the
short name. To list it under the name `skill:` uses, `parseCopilotTranscript` pairs each `skill.invoked` /
`skill.invoked_ref` record with a call by position: 1.0.122 writes the record right after its call's
`tool.execution_complete`, so a record takes the latest successful `skill` call not yet paired whose argument is one of
the record's spellings (`copilotSkillSpellings`, the same set `skill:` drops a call's name for). When the record has a
`pluginName`, the call gets `skillName = copilotSkillName(name, pluginName)`, and `collectInsights` reads
`skillName ?? args.skill`; the call's arguments stay as logged. Two rules decide which call a record takes:

- **The latest matching call, not the oldest.** This is what keeps the project `doctor` and the plugin
  `note-kit:doctor` apart in the plugin fixture: the plugin `doctor` record follows the second `doctor` call, so it
  renames that call, and the first stays `doctor`. The two are two rows, as in `skill:`. The choice also matters when
  an earlier same-name call has no record of its own (a 1.0.117-style log, or a dropped record): the record still
  renames its own call, not the earlier one.
- **A record with no `pluginName` still takes its call.** In the fixture each record already follows its own call, so
  this rule changes nothing there. It matters when a project skill's call and record are followed by a plugin record
  for the same name with no call of its own: that record then finds no call left and renames nothing, instead of
  renaming the project call.

`user-invoked` records (no call) and `context-load` records are not paired. The plugin name comes from the record only,
not from the completion's `restrictedProperties.pluginName`: with no record, `skill:` has the call's name, so the panel
keeps it too. With a CLI that writes the record before its call completes, the record finds no call to pair and the
call keeps its short name, as before.

Not seen: a plugin skill typed as `/<plugin>:<skill>` in the interactive CLI (`-p` has no slash commands), so the
`user-invoked` record's `name` for one is unverified; a prefixed `name` is handled either way.

## Typed skills (SA-359, SA-364)

Checked on 2026-12-08 against GitHub Copilot CLI 1.0.122 on Windows 11, in a real interactive session where the user
typed a project skill as `/<name> …` (record keys and order only; no text kept). What the log held:

- The `skill.invoked` record: `{ name, path, content, disableModelInvocation, source: "project", description,
  trigger: "user-invoked", invokedAtTurn }`. No `pluginName`, `arguments`, `allowedTools`, `toolCallId`,
  `interactionId`, `turnId`, `agentId` or `checkpoint`.
- **Order:** the record came *before* the `user.message` whose `content` is the `/<name> …` text, a few records
  earlier. The prompt before it had already been answered. Between them: a subagent's records (a `task` call's
  subagent), starting with an agent-sourced `user.message` (`source: "agent-<session id>"`, and the record-level
  `agentId` the subagent's other records carry too), then `session.resume`, the record, the `task` call's
  `tool.execution_complete` and `subagent.completed`, and then the prompt.
- No hidden `user.message` with `source: "skill-<name>"`, and no `skill` tool call for the typed skill.

Not seen: a skill picked through a UI affordance with no prompt behind it, a typed plugin skill, and `skill.invoked_ref`
for a typed skill (the session typed it once).

**What `parseCopilotTranscript` does for the details panel:** a model-loaded skill is already in the panel's Skills
list through its `skill` tool call. A `user-invoked` skill makes no tool call, so the transcript sets `typedSkill` on
its prompt, the same field Claude Code's typed `/name` sets. The schema's `user-invoked` means "explicit user action,
such as via a slash command or UI affordance". The record carries no id that ties it to its prompt (only
`invokedAtTurn`, a projected message count), so the match is by position and kept narrow:

- Only `trigger: "user-invoked"` with a non-empty string `name`, and not on an event with `agentId` or
  `checkpoint: true`. The name is the one a user types, `copilotSkillName(name, pluginName)`, as `skill:` has it.
- It goes to the latest prompt if nothing has answered it yet, otherwise it is held for the next prompt. One skill
  per prompt. The real order above takes the second path.
- A prompt is a `user.message` with no `agentId` and no `source`. The schema describes `user.message.source` as
  "e.g. `skill-pdf` for hidden skill injection" and also lists `agent-<agent-id>` for an inter-agent prompt. A
  `skill-` one is not shown at all (see the next section); an `agent-` one is a message from another agent (see
  "Inter-agent messages" below), never a prompt.
- If the same turn (up to the next prompt) also has a successful `skill` call for that skill, the prompt's
  `typedSkill` is dropped, so one use counts once. The call's name is `skillName ?? args.skill`, compared trimmed and
  case-insensitively with the typed skill's `copilotSkillSpellings`. A failed call (`skillCallLoaded` is false)
  counts nowhere, so it leaves the typed skill in place. The real session logged no such call; this is a guard.

A held skill with no prompt after it is not listed. A UI pick with no prompt of its own, if the CLI writes one, would
be attached to the next prompt; the real session had none to check against.

## Hidden skill injections: not shown (SA-363)

**Schema only.** The 1.0.122 session-events schema says `user.message.source` is the "Origin of this message, used for
timeline filtering and attribution (e.g., `skill-pdf` for hidden skill injection or `agent-<agent-id>` for an
inter-agent prompt)". No log seen so far has a `user.message` with a `skill-` source; the real typed-skill session
above had none.

If one turns up, its `content` is the skill's text, which the user never typed. `isHiddenSkillMessage` in
`copilotCliParser.ts` (a `source` that starts with `skill-`, trimmed) keeps it out of everything a prompt feeds:

- `parseCopilotSession`: not in `promptCount`, `firstPrompt`/`lastPrompt` (so not the title when workspace.yaml has
  no name or summary), or the search text.
- `parseCopilotTranscript`: no entry at all, not even a system note. So it is not in the details panel's prompts,
  the transcript panel's prompt count, a handoff, or per-prompt usage, and it never takes a typed skill. The skill is
  still listed with the prompt that typed it (`typedSkill`, above), as Claude Code's typed `/name` is: its own
  injected "Base directory for this skill:" record is dropped the same way.
- `CopilotLive.applyCopilot`: it never takes the running bubble's id, whatever order it comes in.

An `agent-<id>` message has its own rules (the next section). Every other `source` is left as it was:
`session-memory-rollover` has empty `content` and was never shown, and an unknown one with text still shows and still
counts as a prompt in the session facts. A CLI that tagged the typed `/name …` line itself with a `skill-` source would lose that prompt; check this
again if a log ever shows a `skill-` source on a `user.message`.

## Inter-agent messages (SA-386)

The 1.0.122 schema lists `agent-<agent-id>` as a `user.message` `source` "for an inter-agent prompt". There are two
cases, told apart by the record-level `agentId`:

- **A subagent's own first message (`agentId` on the record).** Seen in a real interactive 1.0.122 session: the first
  record of a `task` call's run. Its `source` named the *session's own* id (`agent-<session id>`), not the schema's
  agent id. Its keys: `content`, `transformedContent`, `source`, `messageId`, `interactionId`, `turnId`,
  `parentAgentTaskId`, `delivery`, `hasSubmittedTask`, `supportedNativeDocumentMimeTypes`, `responsesReasoning`,
  `causalDependencies`. It is the run's brief, and SA-343 already handles it with every other `agentId` record: the
  run's card shows it as its prompt, and so does the run's own tab. It is not a session prompt, not in the details
  panel's prompts, and `CopilotLive.applyCopilot` skips it.
- **A top-level one (no `agentId`).** Some agent writing into the main agent's conversation, such as a background run
  reporting back. **Schema only:** no local log has one (the one real `agent-` message carries `agentId`), so its
  shape is taken to be the record above without `agentId`. It is treated as Claude Code's messages from other sessions
  are:
  - `parseCopilotSession`: counted in `peerMessageCount`, not `promptCount`, and not `firstPrompt`/`lastPrompt`. The
    first is `firstPeerMessage`, which titles a session with no workspace name, summary or prompt ("from: text"), as
    `sessionParser` does. Search still finds its text.
  - `parseCopilotTranscript`: a `role: 'peer'` entry, not a prompt and no turn, and it never takes a typed skill. So
    the details panel's prompts, the panel's prompt count and a handoff leave it out with no change of their own. Its
    images, if it has any, show on its row as a prompt's do. `from` is the display name (`agentDisplayName`, else a
    named `agentType`) of the run whose agent id the `source` names, when that run's `subagent.started` is in the log,
    and otherwise "Another agent". A run's own view is unchanged: the message is not one of its records.
  - `CopilotLive.applyCopilot`: it never takes the running bubble's id, as a hidden skill injection does not.
  - The row's pill says "agent message" for a Copilot CLI session ("session message" for Claude Code), and the
    sidebar's comment chip counts it as a message "from other agents".

`isAgentMessage` in `copilotCliParser.ts` (a `source` that starts with `agent-`, trimmed) is the test in all three.
`test/fixtures/copilot-cli-agent-message` is synthetic: the subagent's message is in the real record's shape, and the
top-level ones are that shape without `agentId`. If a real top-level one turns up with another shape, check it here.

## Images: not sent (SA-74)

Checked against GitHub Copilot CLI 1.0.116 on 2026-11-29, in a throwaway folder and session. Chat here in a Copilot CLI
session refuses a pasted or dropped image with a note in the box, and sends nothing.

- **There is no image on stdin.** The prompt is plain text, so an image can only go by file path.
- **`--attachment <path>` exists** ("Attach a file (image or native document) to the initial prompt; only valid in
  non-interactive mode"), and it works with how the chat drives Copilot: `--resume=<id> --output-format json --stream on
  --attachment <png>` with the prompt on stdin ran, and the `user.message` record got
  `"attachments":[{"type":"file","path":"<png>","displayName":"<name>"}]`, with a note in `transformedContent` that
  "images have been attached to this message".
- **But the reply did not see it.** The session's model was `auto`, which picked `mai-code-2-flash`, and it answered
  that it could not tell the colours from the attachment (`supportedNativeDocumentMimeTypes` was `[]`). Asking for
  another model with `--model` (`claude-haiku-5.5`, `claude-haiku-4.5`, `gpt-5.6-luna`) failed at once on the test
  account with `session.error` "Model … is not available" and exit code 1. So whether a model that takes images sees an
  `--attachment` was not shown.

Sending them would also need the image written to a file first, which the chat does not do today. Until a run with a
model that takes images shows it working, the box says plainly that only Claude Code sessions take images.

## Images in the log (SA-341)

Checked against GitHub Copilot CLI 1.0.123 on 2026-12-08, in a throwaway folder and session, deleted afterwards: a
100-byte PNG sent with `--attachment`, the prompt on stdin, `--output-format json`. The bundled
`schemas/session-events.schema.json` of 1.0.93 through 1.0.123 has the same fields.

- **The bytes are in the log.** Before the prompt, a `session.binary_asset` record:
  `data: { assetId: "sha256:…", type: "image", mimeType: "image/png", byteLength, data: "<base64>" }`.
- **The attachment points at it.** The `user.message` has
  `attachments: [{ type: "file", path, displayName, assetId, mimeType, byteLength }]`. The schema says `assetId`,
  `mimeType` and `byteLength` are set "when the file's bytes are interned to an asset (post-resize for images)", and
  `omittedReason` (`too_large`, `asset_unavailable`, `unsupported_format`) when they are not. SA-74's 1.0.116 record had
  only `type`, `path` and `displayName`.
- **A blob attachment** (`type: "blob"`, `mimeType`, inline `data` or an `assetId`) is in the schema, likely for a
  pasted image. No log seen so far has one.

The transcript (`parseCopilotTranscript`, `copilotPromptImages`) keeps a prompt's image attachments on `entry.images`:
a file attachment whose `mimeType` is an image, or with none whose path ends in `.png`, `.jpg`, `.jpeg`, `.gif` or
`.webp`, and a blob whose `mimeType` is an image. Other attachments (text files, folders, selections) are left out, as
are a subagent's (`agentId`). The thumbnail reads the bytes from the asset's line, checked by record `id` and
`assetId`, or from the blob on the prompt's own line. When the log has none, it reads the attached file: an absolute
local path (never a UNC or device path such as `\\host\share\…`, `//host/…`, `\\?\…` or `\\.\…`, which could open a
network connection) with one of those extensions, at most 20 MB, and starting with a PNG, JPEG, GIF or WebP signature.
It is read through one open handle, at most 20 MB and one byte, so a file that grows meanwhile is refused. The webview
gets only a `data:` URI, so it needs no file access. The interactive CLI's paste label in `content` is not known; if it
names the image, the transcript shows it beside the thumbnail.

## Subagent runs (SA-343)

Checked against GitHub Copilot CLI 1.0.123 on 2026-12-08: one throwaway `-p` session in an empty temp folder (deleted
afterwards) whose agent started a subagent with the `task` tool, a real 1.0.122 log with a subagent that was
interrupted, and the `@github/copilot-sdk` 1.0.34 `session-events` typings. Record keys and order only; no text kept.
`test/fixtures/copilot-cli-subagents` has these shapes with synthetic text and ids.

- **The call.** The `task` tool starts a run: arguments `{ description, prompt, agent_type, name, mode: "sync" |
  "background" }`. `agent_type` is `general-purpose`, `explore` or a custom agent's name (Claude Code's Agent call
  names it `subagent_type`); `name` is a short handle the model picks.
- **The run is in the session's own log.** No file of its own: every record it writes carries a top-level `agentId`
  (one UUID per run), in the same events.jsonl. The order seen: the main agent's `assistant.message` with the `task`
  request and its `tool.execution_start`; `subagent.started` `{ toolCallId, agentName, agentDisplayName,
  agentDescription, agentType, executionMode, model, modelSelectionSource, taskModelSource, resumable }`;
  `subagent.configured` `{ model, multiTurn, reasoningEffort? }`; the run's prompt as a `user.message` with `agentId` and
  `source: "agent-<session id>"`; a `system.message`; its own `assistant.turn_start` (`parentToolCallId`),
  `session.usage_record` (`initiator: "sub-agent"`), `assistant.message`, tool calls and `assistant.turn_end`; then
  `subagent.completed` `{ toolCallId, agentName, agentDisplayName, model, firstDispatchedModel, totalToolCalls,
  totalTokens, durationMs, cancelled? }`; then the main agent's `tool.execution_complete` for the `task` call, whose
  `result.content` is the run's reply and whose `toolTelemetry.restrictedProperties.agent_id` names the run.
- **The model.** `subagent.started.model` is the one asked for; the run's own requests may run on another (the probe
  asked for one model and the run answered on another). The run's `assistant.message` and `session.usage_record` carry
  the one it ran on.
- **Interrupted.** In the 1.0.122 log, the turn's Stop ended the run with `subagent.completed` `cancelled: true`, and the
  `task` call returned `success: false` with `error.code: "interrupted"`. The typed-skills fixture, in a 1.0.122
  interactive order, has the call's result before `subagent.completed`, so the parser takes either order.
- **Failed** (typings only): `subagent.failed` `{ toolCallId, agentName, agentDisplayName, error, totalToolCalls?,
  totalTokens?, durationMs? }`.
- **Not seen yet:** a `mode: "background"` run (the typings have `executionMode`; how its reply reaches the main agent
  is not known), and a run another run started. The parser handles both from the shapes above: a background run's
  `task` call returns at once, and the run's card shows its last message once `subagent.completed` comes; a nested run's
  `subagent.started` names a `task` call made by its parent run.

What SessionsAI does with them (`parseCopilotTranscript`):

- Records with an `agentId` are left out of the main view, so a run's prompt is no longer a user bubble and its messages
  and tool calls no longer join the main agent's. `parseCopilotSession` does not count a run's prompt as a prompt of the
  session, nor its model as the session's; search still finds what it said.
- Each run is a `role: 'subagent'` entry right after the `task` call that started it, as Claude Code's are: its
  `agentType` as the name (none for `general-purpose`), its description and prompt, and as its reply the call's result,
  or else the run's last message once it ended. `cancelled` or an interrupted call marks it stopped; `subagent.failed`
  or a failed call gives "The subagent failed: <error>". A `task` call with no `subagent.*` records gets a card from the
  call alone, tied to the run its telemetry names when that run's records are in the log.
- `parseCopilotTranscript(text, { agentId })` is one run's own view for its **Open run** tab: only its records, with its
  prompt, its messages and tool calls, and the runs it started as cards. `{ progress }` collects each run's tokens, tool
  calls, current step, model and effort for its Session details row and card.
- A run counts as running when the log has no end for it and Copilot CLI has the session open (a live
  `inuse.<pid>.lock`) or this window's Chat here runs it.
- Chat here's live reply (`CopilotLive.applyCopilot`) skips streamed records with an `agentId`.
- Stopping one run, or sending one a message, is not offered: a `copilot -p` process per message has no way to reach
  a running subagent. The run's tab turns its box and **Stop** off and says why.

## To-do lists (SA-389)

**Checked 2026-12-09 with GitHub Copilot CLI 1.0.123 on Windows**: one throwaway `--output-format json --stream on`
turn in a temp folder, model `auto` (it picked `mai-code-2-flash`), one premium request, asking for three to-dos set
done, in progress and blocked. The session folder, its process log and the temp folder were deleted afterwards;
`~/.copilot/session-store.db` may still list the session.

**Where the list lives.** Not in `events.jsonl`. The model keeps it with its `sql` tool, in
`session-state/<id>/session.db`, a SQLite file made for the session (none of eight earlier local sessions, none of which had used `sql`, had one).
`sqlite_master` held, as Copilot CLI created it (copied in `test/fixtures/copilot-cli-todos/schema.sql`):

```sql
CREATE TABLE todos (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'done', 'blocked')),
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
    )
CREATE TABLE todo_deps (
        todo_id TEXT NOT NULL,
        depends_on TEXT NOT NULL,
        PRIMARY KEY (todo_id, depends_on),
        FOREIGN KEY (todo_id) REFERENCES todos(id),
        FOREIGN KEY (depends_on) REFERENCES todos(id)
    )
```

`PRAGMA journal_mode` was `delete` (a rollback journal, not WAL). The model wrote one multi-row
`INSERT INTO todos (id, title, description, status) VALUES (…), (…), (…)` with kebab-case ids; `created_at` is
`YYYY-MM-DD HH:MM:SS` UTC and the same for rows one statement made. The database stayed after the process exited.

**What the stream says.** The `sql` call is an ordinary tool call: `assistant.message.toolRequests[]` with
`name: "sql"`, `arguments: { description, query }`, then `tool.execution_start` (same arguments), then
`tool.execution_complete` with `result.content` ("3 row(s) inserted. Last inserted row ID: 3."), `result.detailedContent`
("SQL: <query>\n\n<content>") and `toolTelemetry` (`properties.queryType: "INSERT"`, `restrictedProperties.query`,
`metrics.rowsAffected`). Between start and complete came `session.todos_changed`, **ephemeral and with `data: {}`**:
it says the list changed, not what it now is. Prompt mode's stdout carries it, and so does the SDK runtime's
`session.event` stream (every record goes through the same `handleRecord`). The older `update_todo` tool (a markdown
checklist in the log) is still read where a session used it.

**How SessionsAI reads it** (`src/copilotTodos.ts`, `readCopilotTodos`):

- With Node's built-in `node:sqlite`, `require`d on first use. esbuild leaves it alone (a `node:` builtin). VS Code
  1.148.0, 1.149.0 and 1.149.1 (Electron 43, Node 24.22) have it with no warning, checked by running `Code.exe` with
  `ELECTRON_RUN_AS_NODE`. VS Code 1.90 (Electron 29, Node 20), which `engines.vscode` still allows, has none, and Node
  22 before 22.13 had it only behind `--experimental-sqlite`: there the `require` throws and no Copilot CLI to-do list
  shows (the `update_todo` list still does). The first VS Code release with it was not pinned down.
- **Never writes.** A file whose first 16 bytes are not `SQLite format 3\0` is not opened. A database whose header says
  WAL (byte 18 is 2) with no `-wal` file beside it is opened as `file:…?immutable=1`: checked under Electron 43, a plain
  read-only open of such a database creates empty `-wal` and `-shm` files, and `immutable` creates none. Anything else
  (the rollback journal Copilot CLI uses, or WAL with a writer live and its files already there) is opened
  `readOnly: true` with a 50 ms busy timeout, which uses SQLite's own locks and creates no file. A read-only open refuses
  writes ("attempt to write a readonly database").
- Only the columns that are there are read (`pragma_table_info('todos')`), since the model writes the SQL: `title`, else
  `id`, as the text, `status` mapped `pending`/`in_progress`/`done`/`blocked` to Not started / In progress / Done /
  Blocked (anything else is Not started), ordered by `created_at, rowid`, at most 500 rows. `description` and
  `todo_deps` are not shown.
- No database, no `todos` table, or an error: no list. A busy or mid-write read keeps the last list read and tries
  again next time. The result is cached on the size and time of the database and its `-wal` / `-journal`, so a page
  re-render with nothing changed opens nothing.
- Session details' To-dos and the Chat here to-do panel use the database's list whenever there is one, else the log's
  `update_todo` list. The panel reads the database again when `CopilotLive.todosChanged` (the count of
  `session.todos_changed` records) has moved, and every log change re-renders the tab, which reads it too.

Not checked: whether a subagent's to-dos go to the same database (a `session.todos_changed` with an `agentId` re-reads
it anyway), whether `update_todo` is still offered to the model alongside `sql`, and macOS or Linux.

## `/clear`: sent as a message, same session (SA-129)

Checked against GitHub Copilot CLI 1.0.117 on 2026-11-29, in a throwaway folder and session, deleted afterwards. The
session's first turn was "Reply with only the word apple."; the second was `/clear`, sent the way the chat sends a
message; the third asked, without tools, for the first message of the conversation.

- **Copilot CLI does not run `/clear` as a command here.** The `user.message` record's `content` was `"/clear\n"`, and
  its `transformedContent` had `/clear` as plain prompt text, so it went to the model like any other message.
- **The model may then clear its own context.** The session's model was `auto`, which picked `mai-code-2-flash`. It
  called its `new_context` tool ("Start a new context"), which failed with `checkpoint.md is absent for this agent;
  write it before requesting rollover`. It then wrote that checkpoint with `session_artifacts` and called `new_context`
  again, which worked: a `session.context_cleared` record (`messagesCleared: 10`, plus an `initialMessage`), then a
  second `user.message` with empty `content`, `"source": "session-memory-rollover"` and `"delivery": "queued"`, whose
  `transformedContent` tells the model to continue in a fresh context window and lists the latest user messages. The
  model answered that message by doing the first turn's task again: it replied "apple". The turn cost 3 premium
  requests. Another model, or the same one another time, may just answer the text.
- **The session does not change.** All of it went to the same `events.jsonl`, the `result` line named the same
  `sessionId`, and the next `--resume` of that id worked. Its reply quoted the first message correctly, from the
  list the rollover message carried.

So `/clear` does not leave the tab out of step with the session, as it would for Claude Code (claude-stream-json.md
section 13), and Chat here sends it. Both readers take the turn as it is: the empty rollover `user.message` shows no
bubble and counts as no prompt, and `session.context_cleared` is skipped like any record the chat does not use
(`test/fixtures/copilot-stream/clear.jsonl`). The live tab gives that record's id to no bubble, so a message queued
behind the turn keeps waiting with its "waits" pill and its Edit and Remove (SA-134). `/reset` and `/new` were not
tried, nor whether Copilot CLI rolls over by itself when the context fills.

## The `/` menu: skills only (SA-339)

Checked on 2026-12-08 against GitHub Copilot CLI 1.0.123 on Windows 11, in a throwaway folder with four project
skills, with three one-turn runs sent the way Chat here sends a message (`--output-format json --stream on
--allow-all-tools`, the message on stdin). Model `auto`, which picked `mai-code-2-flash`. 3 premium requests; the
session folders were deleted afterwards.

**What runs from stdin:**

- **A skill named at the start** (`/probe-skill`): `user.message.content` held the text as typed, and the model called
  the `skill` tool (`arguments.skill: "probe-skill"`, `found` true) and followed the skill. So it is agent-invoked, as
  SA-354 saw with `-p`, not a slash command.
- **A skill named mid-message** ("… following /probe-skill."): the same, the `skill` tool was called.
- **A skill with `disable-model-invocation: true`**: not run. The model searched docs and files and answered that the
  command does not exist. Such skills are left out of the menu, as are `user-invocable: false` ones.
- **Built-in slash commands**: not run (see `/clear` above). **MCP prompts and prompt files**: no mechanism found in
  `-p` or stdin mode, and the turn's `commands.changed` came with `commands: []`. The menu has no rows for either.

It is the model that loads the skill: one that ignores `/name` will not. Only one model was tried.

**Where the list comes from, with no model call:**

- `copilot skill list --json`, run in the session's folder (about 1 s), prints `[{ name, description, source, path,
  enabled }]`, where `path` is the skill's folder. Sources seen: `project` (`.github/skills`, `.claude/skills`,
  `.agents/skills`), `personal-agents` (`~/.agents/skills`, `~/.copilot/skills`) and `builtin`. It does not say
  `disable-model-invocation` or `user-invocable`, so `src/copilotSkills.ts` reads the `SKILL.md` frontmatter (the first
  16 KB, never on a network path).
- Each turn's stdout carries `session.skills_loaded` (ephemeral, not in `events.jsonl`; SA-354) with
  `skills[]: { name, commandName, description, source, userInvocable, enabled, path }`. Built-in skills and
  `user-invocable: false` ones have `userInvocable: false`; a `disable-model-invocation: true` skill still shows
  `userInvocable: true`, so the frontmatter is read here too. Whether `path` is the folder or the `SKILL.md` was not
  pinned down; both are read.

**What the menu does** (`CopilotSkillCatalog`): nothing is read when a tab opens. The first `/` typed in a Copilot CLI
tab asks for the folder's list (the page asks even with no rows, `commandsAsk`), and `skill list` runs then; a list
older than ten minutes is read again on the next `/`, and a failed read is retried after a minute. Each turn's
`session.skills_loaded` replaces the folder's list and counts as a read. Rows are kept that are enabled, not built in,
not `userInvocable: false` and whose frontmatter does not rule them out; every row is offered mid-message. The row's
name is `commandName` when it is a valid name, else `name`. *Unverified:* a plugin skill's `commandName`
(`<plugin>:<skill>` is assumed; no plugin was installed for the probe).

This check ran one process per message. In the long-lived runtime a session has the skills "Folder trust" above gives it, and
the menu shows those (SA-691).

## `@path` mentions: a menu without spaced paths (SA-124, SA-318)

Chat here offers the `@` menu in Copilot CLI tabs (SA-318), the same list as in Claude Code tabs with every path that
holds whitespace or an `@` left out, and the picked path goes in as `@path ` unquoted (`mentionable` and `mentionText`
in `media/mentions.js`, chosen by the composer's `chat.mentions`, `'copilot'` here). The two checks below are why: the
first (SA-124) left the menu out, as Copilot CLI only names a mentioned file to the model; the follow-up (SA-156) found
the model opens a tagged file with `view`, which the Read only mode allows, and that a mention ends at whitespace or a
second `@` with no quoting or escape, so a spaced path cannot be mentioned in any form.

### First check (SA-124)

Checked against GitHub Copilot CLI 1.0.117 on 2026-11-30, a new throwaway session in a throwaway folder holding
`notes.txt` and `my folder/secret file.txt`, both deleted afterwards. The prompt on stdin asked for both files' content
with `@notes.txt` and `@"my folder/secret file.txt"`, with `--deny-tool=view --deny-tool=shell`.

- `@notes.txt` was recognised: the `user.message` record got `"attachments":[{"type":"file","path":"<folder>\\notes.txt","displayName":"@notes.txt","taggedFilesEntry":"* <folder>\\notes.txt (2 lines)"}]`.
  That entry names the file and its length, not its content, and the model (`auto`) answered that it could not see
  the file, with `view` denied. With `view` allowed (the Read only mode) it could read it as it reads any file.
- `@"my folder/secret file.txt"` was not recognised: no attachment, and the text went as typed.

So Chat here at first offered the `@` menu in Claude Code tabs only (claude-stream-json.md section 19). A mention typed
by hand went to Copilot as typed, as it still does.

### Follow-up check (SA-156)

Checked against GitHub Copilot CLI 1.0.117 on 2026-12-05: four new throwaway sessions in a throwaway folder holding
`notes.txt`, `docs/a.md` and `my folder/secret file.txt`, run the way the chat runs a turn (prompt on stdin,
`--output-format json --stream on`), all deleted afterwards. The model was `auto`, which picked `mai-code-2-flash` each
time.

**The model reads a tagged file when `view` is allowed.** In the Read only mode (no allowances), "What is the secret word
in @notes.txt?" was answered correctly twice out of two: the model called `view` on the attachment's path and answered
from it. In one of the two, its first `view` call had a broken path and failed, and it retried with the right one. A
third run, "Summarise @notes.txt … and say what @docs holds", viewed both and answered both. Three runs is not proof that
it always does, but nothing in them suggests it skips a tag.

**What stdin recognises.** One prompt carried nine mentions, with `view` and `shell` denied so only the attachments
counted:

| Typed | Attached |
|---|---|
| `@notes.txt` | yes, `file` |
| `@docs` | yes, `directory`, `taggedFilesEntry` "(1 items)" |
| `(@notes.txt:1)` | yes, with `lineRange` 1-1 and "(line 1 of N lines)"; the brackets were stripped |
| `@./notes.txt` | yes |
| `@my\ folder/secret\ file.txt` | no |
| `@'my folder/secret file.txt'` | no |
| `"@my folder/secret file.txt"` | no |
| `@"my folder/secret file.txt"` | no |
| `@my%20folder/secret%20file.txt` | no |

**Why no form takes a space.** Copilot CLI's own source (`cli-main.js` in the 1.0.117 package) finds mentions in the text
with `/(?<![a-zA-Z0-9])(@[^\s@]+)/g`, so a mention ends at the first whitespace and there is no quoting or escape. Trailing
`.,;!?:` and closing brackets or quotes are trimmed, `~` is expanded, and an absolute path or a `:N` / `:N-M` line range
is taken. Its interactive `@` picker inserts the picked path **unquoted** (`@${relativePath}` plus a space) and remembers
the pick by its position in the box. That remembered pick is how a spaced path reaches the interactive CLI. Piped stdin
carries text only, so the chat has no way to send it.

So an `@` menu in Copilot CLI tabs could insert `@path ` for any path without whitespace, and Copilot would attach it as a
reference the model then opens. A path with a space in it cannot be mentioned at all. The user chose to offer the menu
without those paths (SA-318, top of this section).

## Picking the model (SA-334)

Checked against GitHub Copilot CLI 1.0.117 (plan step) and 1.0.122 (build) on Windows, 2026-12-07, with no model call:
only `--help`, `help config` and, at 1.0.117, an ACP `initialize` and `session/new` whose two empty session folders were
deleted. Nothing was left under `~/.copilot`: `help config` writes no log and no session.

**Where the list comes from.** Copilot CLI has no command or flag that lists the models an account can use. `--model
<model>` takes any id ("use 'auto' to let Copilot pick automatically"). `copilot help config` lists the values its `model`
setting takes, one `- "<id>"` line each under the line that starts `` `model`: `` (32 ids at 1.0.117, 35 at 1.0.122:
claude-\*, gpt-\*, mai-code-\*, gemini-\*, grok-\*, kimi-\*). That is the catalog of the CLI build, **not** what the
account has: the Images check above had `claude-haiku-4.5` and others from it refused on the test account. ACP
`session/new` offers only `mode` and `allow_all` config options, and `~/.copilot` caches no model list. So the picker
offers Default (no `--model`), Auto (`--model=auto`) and that catalog, and says the account may not have every entry.
`src/copilotModels.ts` reads it once per window per copilot executable, keeps only ids `isCopilotModel` takes, and falls
back to Default, Auto and the session's own model when the read fails or finds no list. A list that was read is kept for
the window. A failed read is kept for 60 s (`COPILOT_MODELS_RETRY_MS`); the first request for the list after that reads
it once more, with the fallback still shown, so a slow first start of copilot recovers without a window reload.

**The id on the command line.** A turn may run through cmd.exe (a `.cmd` shim that isn't npm's), so `--model=<id>` is passed only
for ids of letters, digits, `.`, `_` and `-` (`isCopilotModel`). A turn whose model fails that check starts no process,
and the tab says why.

**Where the picker starts.** A session's `model` (what `parseCopilotSession` gave before) is the model that answered,
which with `auto` is the one Copilot picked (`mai-code-2-flash`, say); passing that back would pin it. The picker starts
on `selectedModel` instead: the last `session.model_change`'s `newModel`, `auto` included, else `session.start`'s
`selectedModel`. The logs read for SA-334 (1.0.117 and 1.0.122) had a `session.model_change` (`source: "startup"`, or
`cause: "initial_resolution"`) at each start, and no `selectedModel` on `session.start`; a session started in prompt mode
at 1.0.122 has it on `session.start` instead (SA-357, below). A change to a model Copilot CLI then refused does not
count (below).

**A refused model.** A turn that passed `--model=X`, failed, and printed an error (a `session.error`, or plain text)
that names X and says it is not available counts as refused (`refusesModel`). So does a turn that passed no `--model`
whose error names the model the session is set to (its `session.resume`'s `selectedModel`). Because Copilot CLI keeps a
refused model as the session's (below), going back to Default would be refused the same way: the chat goes back to the
model of its last turn that went through (unless that is the model refused now, say one the account has lost since),
else the model the session was set to before the refused turn (that turn's `session.resume` `selectedModel`), unless
another was picked meanwhile, and says so. Default only when neither is known,
and then the notice says to pick another model if the next message is refused too. A message the turn never took goes
back to the box as for any failed turn. The session parser leaves a refused model out of `selectedModel` (and `model`),
so a tab opened later does not start on it. It goes back to the setting the session was on just before the refused
change: an earlier change no turn ran under (a `/model` and a quit, say) still counts, as it would at the end of the log.
Whether `/model` with no turn writes a `session.model_change` at all is not checked.

**A model the account has lost since (SA-367).** A model a turn ran under can be refused later. A resume with no
`--model` then writes no `session.model_change`, only `session.resume` `{ selectedModel: X }` and the refusing
`session.error` (below). When such an error refuses the setting a turn already ran under, and no unconfirmed change is
left to blame, the parser goes back one step in the chain of settings turns ran under (all of X's places in it go), or
to `auto` if the session never ran on anything else; `model` stays the model that last answered. If the setting
refused is `auto` itself and nothing else ran, the setting is left unset (Default), since `auto` would be refused again.
A `--model=X` refused after turns ran under X drops both the change and X the same way. That this pair reaches the
session log is inferred from SA-357, which saw it on stdout for a plain resume (and saw the refused `--model` records
reach the log with the same ids); it was not seen in a log. A log without the pair parses exactly as before, so if the
inference is wrong nothing changes. `refusesModel` matches the model as a whole id, case-insensitive: a refusal of
`gpt-5-mini` or `gpt-5.1` is no refusal of `gpt-5`, since Copilot model ids are often prefixes of each other. It takes
terminal colour (CSI) sequences out of the text first. When the text has the `Model "<id>" is not available` phrase,
only the ids quoted in it count, so a refusal that suggests another model by name does not refuse that one; text
without the phrase falls back to the whole-id search. Limits: a
model the account gets back later is not picked up until a `session.model_change` names it again, because
`selectedModel` does not follow `session.resume`'s `selectedModel`. And the step back to `auto` is taken before anything
shows that Auto is refused too: a new tab opened then starts on `auto`, and only if a later refusal of `auto` reaches the
log does the setting go to unset as above (until then the chat's own refused-model path handles it).

**Never back to a model known to be refused (SA-368).** If Auto is refused too, the `--model=auto` turn's
`session.resume` says the session is on X, the model refused before, and going back to X would only be refused again.
So the chat keeps the models it knows are refused: those the log's `session.error` records refused (the parser's
`refusedModels`, checked against each unconfirmed change, the setting, and the last `session.resume` `selectedModel`;
the tab passes them to the chat), and each one the chat itself sees refused. A model leaves the set once a turn goes
through on it, in the log or in the chat, so a model the account gets back is usable again. After a refusal the chat goes
back neither to its last good turn's model nor to the session's earlier model when that one is in the set; with neither
left it goes to Default, and the notice names the model refused earlier and asks for another pick, without the "if the
next message is refused too" hedge (the session now keeps the model just refused). The rule applies to any refused
model, not only `auto`.

**A hint when only Auto works (SA-371).** SA-357's test account allowed only Auto. The model picker says the account
may allow only Auto (a note row above the list, which the listbox names in `aria-describedby`, and a tooltip line; the
list itself is unchanged) while three things hold: a model other than `auto` was refused, a turn has gone through on
`auto` since, and no turn has gone through on another model since. Auto known refused turns it off.

The state is two facts kept apart, `AutoOnlyState` (`explicitRefused`: a refusal stands; `autoWorked`: an Auto turn
went through since), and `autoOnlyHolds` reads the hint from them and the refused models. Keeping them apart means a
chat made again between a refusal and the first Auto turn still knows of the refusal. The chat keeps them (a turn's
model is its `--model`, else its `session.resume` `selectedModel`; a Default turn with neither counts for nothing) and
tells the tab through `onAutoOnly` whenever either changes. The parser gives `SessionInfo.autoOnlyState` by the same
rule over the log, where a turn is a `confirm` on the session's model, so a tab opened later on such a session shows
the hint at once. That a refusal reaches the log was observed, not inferred: SA-357's run with 1.0.122 (below) saw a
refused `--model` turn's records reach the log with the same ids as on stdout.

Which side wins: the tab keeps its chat's last word with the time of the last record its copy of the log had when the
turn the chat spoke of started (`lastTime`, noted from the chat's `onTurnStart`). The chat's word stands until a
reload brings a record after that time. Such a reload has (some of) the chat's own turn in it, and anything else that
ran on the session by then (a turn in a terminal resume, say), so from then on the newer log wins: the tab drops its
word, a chat it still has takes the log's state (`syncAutoOnly`), and its next chat starts from the log. Taking the
time at the turn's start, not when the chat speaks, matters because the chat speaks only once its process has closed,
and the log reload waits for 1.5 s without a write (5 s at most): a terminal's turn that reached a reload while the
process was still closing would otherwise count as older than the chat's word. A reload in the middle of the chat's own
turn can make the hint follow the log for a moment; the turn's last records put it right. Comparing the log's state
instead would miss a chat's turn and a terminal's that land before one reload and leave the state as it was before both.
The tab's word is also dropped when the tab shows another session.

### What a refused model and a plain resume do (SA-357)

Checked with one throwaway session against GitHub Copilot CLI 1.0.122 on Windows, 2026-12-08, in prompt mode (`copilot
[--resume=<id>] --output-format json --stream on [--model=<id>]`, message on stdin, read-only). It cost 2 premium
requests: a refused model costs none (`result.usage.premiumRequests` does not rise; it is the session's running total,
not the turn's). The session folders, the temp folder and the run's `~/.copilot/logs/process-*.log` files were deleted
afterwards; `~/.copilot/session-store.db` still lists the sessions.

The test account's plan had one model (`session.auto_mode_resolved` `availableModels: ["mai-code-2-flash"]`), and
every explicit `--model` was refused, including `mai-code-2-flash` itself, `mai-code-1.1-flash`, `gpt-6-luna` and
`gemini-3.8-flash`, which Auto had answered with in earlier sessions. Only `auto` went through. So "refused" here may
also mean "this plan only allows Auto", which the message does not tell apart.

**A refused `--model` on a resume.** stdout, in order (ephemeral records left out): `session.resume` (its
`selectedModel` is the session's model before this turn), `session.model_change` `{ previousModel: <before>, newModel:
X, source: "startup" }`, a second `session.model_change` `{ previousModel: X, newModel: X, reasoningEffort: "medium",
source: "startup" }` (only the first time X is set), then `session.error` `{ errorType: "query", message: "Execution
failed: Model \"X\" is not available.", originatingMessageId }`, `assistant.idle` (ephemeral) and `result` with
`exitCode: 1`; the process exits with 1 and writes nothing to stderr. There is no `user.message`: the message is never
taken. The log gets the same records with the same ids (not the ephemeral ones), then `session.shutdown`. So **the
refused model is written to the log as the session's model**, and the next `session.resume` says `selectedModel: X`.
The wording is the same for an id no catalog has (`gpt-example-9`) and a catalog model the account lacks
(`claude-haiku-4.5`).

**A refused `--model` on a new session** (no `--resume`): `session.start` with `selectedModel: X` (and no
`session.model_change`), `session.info`, `session.error` as above, `result` `exitCode: 1`. The session folder is made
all the same, with no `user.message` in it.

**A resume with no `--model` keeps the session's model**, whatever it is: after a refused `--model=claude-haiku-4.5`,
a plain `--resume` printed `session.resume` `{ selectedModel: "claude-haiku-4.5" }` and was refused at once with the
same error, no `session.model_change`. No `model` setting was in `~/.copilot/config.json`, so the setting did not
come into it; whether a `model` setting overrides the session's on resume is not checked. A resume with `--model=auto`
then went through: `session.model_change` (`previousModel: "claude-haiku-4.5"`, `newModel: "auto"`), then
`session.auto_mode_resolved`, `user.message` and the reply.

**What reaches stdout.** On a turn that goes through, stdout carries the log's records with the same ids, so
`session.auto_mode_resolved` (`chosenModel`) and `assistant.message` (`model`) are there as in the log, on a new
session and on a resume alike; stdout adds ephemeral records such as `session.tools_updated` `{ model }`,
`model.call_start` `{ model }` and `model.call_final_result` `{ model }`. In prompt mode at 1.0.122, a new session's
`session.start` has `selectedModel` (`auto` for `--model=auto`) and no `session.model_change` follows it; the
`session.model_change` at each start noted above comes from other ways of starting.

**Not checked:** a third paid turn (a plain resume after the `--model=auto` turn, to see the session stay on `auto`)
was refused by the agent's permission system and not run. That a plain resume keeps the session's model is shown by the
refused case above.

## Picking the reasoning effort (SA-338)

Checked against GitHub Copilot CLI 1.0.123 on Windows, 2026-12-08.

**The flag.** `--reasoning-effort <level>` takes `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`;
`copilot --help` says the supported levels depend on the model. The `=` form parses. A value outside the list is
refused by the argument parser before anything starts (plain text, `invalid value 'x' for '--reasoning-effort
<level>'`). `copilot help config` lists a setting `effortLevel` with the same levels; unset, a model runs at its own
default, "medium for most models". The interactive `/model` picker steps through each model's levels, but nothing
lists which levels a model has: not `help config`, not `help providers`, not ACP `session/new` (its config options are
still only `mode` and `allow_all`), and nothing cached under `~/.copilot`.

**Auto refuses every level.** `--model=auto --reasoning-effort=low` on a new session: stdout gets `session.start`
(`selectedModel: "auto"`), then stderr plain text
`Error: Model "auto" does not support reasoning effort configuration (requested: "low").`, exit code 1, and no
`user.message`: the message is not taken. The same refusal on a `--resume` was not probed; it is expected to match.

**A level the model lacks (2026-12-29, in the runtime).** `session.create` with `claude-haiku-4.5` and `high` fails with
"session construction failed: Model 'claude-haiku-4.5' does not support reasoning effort configuration. Use models.list to
check which models support reasoning effort." The tab puts the effort back on Default and the message back in the box.
`gpt-6-luna` and `gpt-5.6-luna` ran at `low`, `claude-sonnet-5.5` at `medium`. Other models and levels, and the wording
with one process per message, were not checked.

**The logs already carry the level:** `session.model_change.reasoningEffort` and the usage records' `reasoningEffort`
(`usage.effort`, see Usage records).

**What the tab does.** An effort chip beside the model chip offers Default and the seven levels. A level goes as
`--reasoning-effort=<level>` after `--model` (copilotChatArgs), from the next message; Default passes nothing, and a
turn with `--model=auto` passes nothing whatever is picked (the chip is greyed out while the model chip is on Auto, and
keeps the level for when another model is picked). Unlike a Claude Code tab, the chip starts on Default, never on the
level the session last ran at, which is only marked **(last used)** in its list: with Auto as the user's own Copilot
model, inheriting the level would make every turn fail. A failed turn whose error says the model "does not support
reasoning effort" (stdout `session.error` or plain stderr, CSI sequences taken out) puts the chat back on Default
effort, returns the message to the box, and says so in the tab; that covers a Default-model turn on an account whose
own model is Auto. Continue in terminal does not pass the level (SA-388).

## Permissions

This section is the per-message fallback; the long-lived chat answers each request instead (see "Long-lived chat"),
mapping the same three modes and adding Ask me and Assisted. Those two cannot work here, so a chat that falls back in one
goes to Read only and says so. In prompt mode Copilot CLI cannot ask. A tool call no rule allows is declined at once: the log records
`permission.requested`, then `permission.completed` with `"kind": "denied-no-approval-rule-and-could-not-request-from-user"`
(neither is on stdout), and stdout has `tool.execution_complete` with `success: false` and `error.code: "denied"`. The
model carries on without it.

With no allowances, reading a file in the session's folder (`view`) ran; creating a file (`apply_patch`) and a shell
command (`powershell`) were declined. With `--allow-tool=write` the file edit ran and the shell command was still
declined. So the picker maps:

| Mode | Arguments | What runs |
|---|---|---|
| Read only | none | reading and searching in the session's folder |
| Allow edits | `--allow-tool=write` | file edits as well |
| Allow all tools | `--allow-all-tools` | shell commands too; paths are still limited to the folder (no `--allow-all-paths`) |

## Stop

In the long-lived chat Stop asks the runtime to abort the turn first (see "Long-lived chat"); the kill below is what
happens to a per-message turn, and to a runtime whose turn has not ended 3 s after the abort.

Stop kills the turn's process tree (`src/copilotProcess.ts`). On Windows the chat runs `taskkill /pid <pid> /T /F`,
so a shim's `copilot` and any command it was running go too. On macOS and Linux each turn starts detached, as the
leader of its own process group, which the commands copilot starts join. Stop sends SIGTERM to that group, and SIGKILL
3 s later if `copilot` itself is still running. The SIGKILL is skipped once `copilot` has exited, because its pid (the
group's id) may then belong to another process. A detached turn no longer gets signals sent to the extension host's
group. If the extension host dies without stopping a turn, the turn's output pipe closes, and copilot is expected to end
the next time it writes to it. That case has not been tested.

`test/copilotProcess.test.js` checks this with a stand-in turn that starts a command, on a Linux runner in CI's
`process-tree` job and a macOS one in `test-macos.yml` (weekly, by hand and on PRs into `main`). It has not been
checked with the real Copilot CLI on either platform.

A run killed mid-reply left the log ending at `assistant.turn_start` with no `turn_end`; the next `--resume` of the
session worked normally.

## Finding and starting `copilot` on Windows

The lookups (`resolveExecutable` for Chat here, `terminalCommandParts` for a terminal) take only the folders the PATH
names in full (`commandPathFolders` in `src/programs.ts`) and give a full path, since the process works in another folder than
the one they look from. A folder that can't be reached is passed over. How a script is then started:

- **npm's `copilot.cmd`** is left out (`shimProgram`): node starts with the file the script names, no cmd.exe. The whole
  text must be what npm writes for a file of `@github/copilot`, that file must be inside the script's folder, and node
  must be a `node.exe`, beside the script or the first `node` on the PATH as cmd.exe reads it (`scriptPathFolders`: a
  space round an entry is part of the folder's name). npm writes two texts: 7 to 11 take `.JS` out of `PATHEXT` in the
  block, and 12 (cmd-shim 9.0.2) on the last line. In a terminal the script runs after all, as below, when
  `terminal.integrated.env.windows` sets a `PATH`: it then finds the terminal's own node. A PATH that another extension
  or a shell's profile changes can't be seen. Copilot CLI's environment is then the one it
  has as `copilot.exe`, and each argument arrives whole. Tried with `@github/copilot` 1.0.129: `--version`,
  `skill list --json` and `help config` print the same as through the script.
- **Any other `.cmd` or `.bat`**, and `cmd /c copilot` in a terminal (also as `${env:ComSpec} /c copilot`: a variable VS
  Code fills in is filled in here first, and one whose value isn't certain, or has a variable in it, gets the variable below too), runs through cmd.exe with
  `NoDefaultCurrentDirectoryInExePath=1` (`SCRIPT_ENV`), so cmd.exe looks for the programs the script names on the PATH
  only, as PowerShell does. Copilot CLI and its commands get the variable too: in cmd.exe they need `.\` before a script
  in the current folder, and an `npm run` script that names one without it fails. Claude Code terminals through another
  script than npm's get it as well (`claudeShell`); Claude Code sets it for its own commands anyway.

Lines typed into a terminal (Resume, Send, Continue in Copilot CLI) are left to the terminal's shell.

## Continue in terminal (SA-335)

Continue in terminal starts Copilot CLI as the terminal's own process, `<copilotCommand> --resume <id>` (with `--model <id>`
only when the tab's model chip is on a model, picked or seeded, and the id passes `isCopilotModel`: a script runs
the terminal's process through cmd.exe too; `copilotTerminalArgs`), not typed into a shell as Resume does. Its exit ends the terminal, which is how
the tab knows the session is free again. On Windows a bare `copilotCommand` is looked up on the PATH as `copilot.exe`,
then as a `copilot.cmd` or `.bat` shim (`copilotCommand` in `src/terminalCommand.ts`), and started as in
[Finding and starting `copilot` on Windows](#finding-and-starting-copilot-on-windows). The
id is checked with `unsafeCopilotSessionId` first, as for Resume.

Copilot CLI keeps no registry of running sessions with a busy or idle state, as Claude Code does. It does write
`session-state/<id>/inuse.<pid>.lock` while it runs, but that says the session is open, not whether a turn is running.
So **Back to chat here** types `/exit` at once, with no question. If the process is still up 10 s later, the tab says
so and tells the user to let the reply finish or stop it in the terminal, then type `/exit` there.

**During a turn (CLI 1.0.123, 2026-12-29, one try):** Copilot CLI takes `/exit` at once. It was gone in about 2 s and the
reply was lost: the log has the prompt, then `session.shutdown`. The tab said nothing about it (SA-694).

## Agents (SA-676)

Checked against GitHub Copilot CLI 1.0.123 on Windows (native `copilot.exe`), 2026-12-28 and 29, in throwaway repos with
`COPILOT_HOME` and `COPILOT_CACHE_HOME` in a temp folder. The runs that answered a prompt used about 28 AI credits; the rest
called no model. `src/copilotAgents.ts` lists the agents, `agentStepFor` in `src/extension.ts` offers them.

**Which files.** `copilot help agents` says most of it; the rest is from the runtime's own list.
- Personal agents (`$COPILOT_HOME/agents`, else `~/.copilot/agents`) win, then every `.github/agents`, the nearest first, then
  every `.claude/agents`, the nearest first. It looks in the start folder and its parents up to the repository's root (a
  worktree is its own), else up to the home folder, or to the drive's root for a folder outside home. `~/.claude/agents` is
  never read, not even when the session starts in the home folder.
- **`COPILOT_HOME` is the terminal's**, not always VS Code's own (`terminalVariable` in `src/terminalEnv.ts`, after the code
  of VS Code 1.151.1). The default terminal profile's `env` wins over `terminal.integrated.env.*`, which wins over VS Code's
  environment; null takes the variable away. Only `${env:NAME}` is filled in here. With any other `${...}`, a path that is
  not absolute, or a profile that sets it while no default profile is chosen, the folder can't be told: the step then lists
  only the project's agents and says so. What a shell's startup file or another extension sets can't be seen, so such a
  folder is not listed. `copilotUserAgentsDir` is the folder for a Copilot CLI the extension starts itself, with VS Code's
  own environment.
- **Its home folder is the terminal's too** (`copilotTerminalHome`), read from the same settings: `USERPROFILE` on Windows,
  where `HOME` changes nothing, and `HOME` elsewhere. Checked on Windows with `COPILOT_HOME` unset or empty: Copilot CLI
  read its agents and wrote its `.copilot` under `USERPROFILE`, and walked up to that folder and no further. macOS and
  Linux were not checked. When the variable is taken away or can't be told, no personal agents are listed unless
  `COPILOT_HOME` is set, and outside a repository only the start folder is looked in, not its parents.
- The id is the file's name without `.agent.md` or `.md`, case-sensitive; `.MD` is not read. Subfolders count, which the help
  does not say: `sub/nested.md` is `sub--nested`. In one folder `x.agent.md` beats `x.md`, and a file beats one in a subfolder.
  Names that start with a dot are skipped.
- Linked folders are followed (junctions; a link to a single file was not checked, since making one needs rights the test
  account lacks). A folder linked twice counts once, and a link back to a parent ends there.
- Not loaded: no frontmatter, no `description` or one that is no string, YAML that does not parse (an unquoted `description`
  with `: ` in it is common), a known field of the wrong kind (`tools` as a map, `skills` as a string), a server in
  `mcp-servers` without `tools`, without `command` and `args` (`url` for `http` and `sse`), or with a `timeout` that isn't a
  whole number above 0 (`5.0` isn't one), a file that is not UTF-8, or
  one of 2 MB. A file that does not load does not hide another with its id. `parseCopilotAgent` leaves the same ones out,
  because starting as one goes on without the role. A map in braces is read like one on lines. What it doesn't follow:
  it refuses some rare YAML that Copilot CLI takes (`unread` in the recorded files), such as `{a}`, a key with no colon, and a
  comment at the end of a line inside brackets or braces that go on below it. And it doesn't look into `hooks`, some of which
  Copilot CLI refuses.
- `user-invocable: false` keeps an agent out of Copilot CLI's list; `--agent` still starts it.

**Our own limits.** The picker waits for this list, in the extension host, and a repository can hold anything: without limits one
200 KB file of brackets in brackets takes all of its memory. So `src/copilotAgents.ts` stops at limits Copilot CLI does not have.
- One file: 1 MB, 64 KB (65,536 characters) of frontmatter, and maps and lists 20 deep, counting the frontmatter itself. The
  hooks and MCP servers of a real file go about 6 deep. A file past one of these is left out, like one that does not load.
- The whole list, over every agents folder: 1000 files and folders looked at, whatever they are, and 8 MB read. Past one of
  these the list ends with what was found so far. Personal agents come first, so a repository cannot push them out.
- Folders in each other: 20.

These are counts, not a time limit, so that a slow disk does not change the list. An agent left out by one can still be typed.

`node scripts/check-copilot-agents.mjs` compares all of this with a real `copilot`, over the files of
`test/fixtures/copilot-agents/shapes.json` and several folder layouts. It sends no message, so it costs nothing. Run it when a
new Copilot CLI is out; `--write` records what that one says of the files, which the unit tests then hold the reader to.

**`--agent`.** It takes the id, and the frontmatter's `name:` too.
- **A name it doesn't know:** with `-p` it exits with 1. Interactively, which is how SessionsAI starts it, it prints
  `Custom agent "x" not found`, then sends the `-i` message all the same, with no role and every tool. A file it cannot load does
  the same. Claude Code stops instead. That is why the name box warns about a name that was not found.
- **With `--resume`:** it switches the session to that agent, and later plain resumes keep it. A plain resume keeps the agent
  the session has, read again by its name. There is no `--agent default`, so a command line cannot take a role off.
- **With `--model` and `--reasoning-effort`:** both beat the role's own, and the role's own beat the user's settings. With
  `--model auto` the role's model is not used and its effort does no harm. On a resume, a role with a model changes the
  session's model.
- **Folders not yet trusted:** project agents load once the user answers the trust question.

**A role written for Claude Code** starts and follows its instructions, but:
- `model: opus` or `haiku` is no Copilot id: Copilot CLI warns and uses the current model. `effort:`, `isolation:` and
  `disallowedTools:` are ignored with a warning.
- A name in `tools:` that it doesn't know is dropped without a word, and a list of only such names leaves almost no tools.

So a row from `.claude/agents` says that some tools may not work, unless its `tools:` has a `server/tool` name
(`namesCopilotTools`), which Claude Code doesn't use.

**One file for both tools (SA-881).** Add Agents writes such files (`templates/agents/`): Claude Code's names, then Copilot
CLI's. Checked 2026-12-31 on Windows with Copilot CLI 1.0.129 and Claude Code 2.1.358, by the tools a stand-in model was
offered:

| Name in `tools:` | Copilot CLI gives |
|---|---|
| `Read`, `Edit`, `Write`, `Grep`, `Glob`, `WebFetch`, `Skill`, `TodoWrite` | its own tool for that |
| `Bash` | nothing on Windows |
| `PowerShell`, `shell`, `execute` | the shell |
| `mcp__agent-vault__*`, and `agent-vault` alone, which `copilot help agents` says gives all of a server's tools | nothing |
| `agent-vault/*`, `agent-vault/vault_get_item` | all of the server's tools, that one tool |
| `agent-vault/vault_get_*` | nothing: there is no other wildcard |
| `Agent(worker, reviewer)`, `AskUserQuestion`, `WebSearch` | nothing |
| `Agent`, `task` | `task`, `read_agent`, `list_agents`, `write_agent` |
| `ask_user` | `ask_user`, but never in a subagent |

- **Nothing takes a tool out again**: not `disallowedTools`, `disallowed-tools`, `excluded-tools`, `!name` or `-name`. So the
  roles name the vault's tools one by one, less the four they withhold. A main session gets `skill` and `sql` as well.
- **Effort is `reasoning-effort`.** GitHub's CLI reference has `reasoningEffort` and `modelPolicy`; both are ignored with a
  warning. `copilot help agents` has the names that work.
- `strict-tools-list` made no difference to a subagent's tools here. The docs say that one gets default tools without it, so
  the reviewer has it.
- A subagent gets `CLAUDE.md` and `AGENTS.md` only with `include-custom-instructions: true`. `disable-model-invocation: true`
  keeps a role from being started with `task`; `--agent` still starts it.
- `task` has no setting for the folder, and each command starts in the session's folder again. So the worktree is up to the
  role's text. In real runs `claude-haiku-5.5` and `gpt-6-luna` kept to it, and `claude-haiku-4.5` did not.
- A worktree is a repository's root of its own to Copilot CLI, so agents that Git ignores are not found from there.
- Copilot CLI doesn't follow `permissions.ask` and `deny` in `.claude/settings.json`: under `--allow-all-tools`, `git merge`
  and `git tag` ran. Add Agents offers a hook in their place (see "The hook that asks").
- In Claude Code, the extra names and fields change nothing: the same tools for each role, as a main session and as a
  subagent, and the orchestrator can start only the other two.

`node scripts/check-copilot-roles.mjs` checks the packaged roles for this with a real `copilot` and a real `claude`, on a
stand-in model. With `--real worker` or `--real orchestrator` it has the role do a small item in a throwaway repo, on the
signed-in account (1.1 and 2.3 AI credits on `claude-haiku-5.5`), and reads what came of it from Git, the vault and the log.

**On the command line.** The id is typed into the terminal's shell as `--agent "<id>"`. `isCopilotAgent` says which ones can be,
and the same check runs again before a chat ends, a log is read or a file is written. `--agent "with space"` arrived whole
from PowerShell 5.1, cmd and Git Bash.

**Not checked:** macOS and Linux; Copilot CLI installed as an npm `.cmd` script; agents from plugins and organizations; agent
files that are links themselves; the Opus models; answering No to the trust question.

### The hook that asks (SA-888)

Copilot CLI has no ask rules that a repo can set: `copilot help permissions` says they come from an organization's policy. So
Add Agents offers a [`preToolUse` hook](https://docs.github.com/en/copilot/reference/hooks-reference) that answers `ask` for the
commands Claude Code's rules ask about. `src/vaultCopilotHook.ts` writes it to `.github/hooks/sessionsai-ask-first.json`: a file
of its own, so nothing of the user's is edited, and one Claude Code doesn't read. In `.claude/settings.json` both would run it.

**What a question does** (1.0.129 on Windows, a stand-in model and judge):

| Where | What happens |
|---|---|
| Terminal, Manual or Allow all | one question, also for a subagent's command |
| Terminal, Assisted | the judge first: its yes runs the command, its no shows the question |
| Terminal, Autopilot; `copilot -p`, a subagent's command too | refused |
| `copilot -p --assisted-approval` | the judge decides |
| The runtime in `manual` and `assisted` | `permission.requested` of kind `hook`, before the tool's own request |

- **A yes is the only question.** After it the runtime sends no request for the tool, not even for a path outside the folder. It
  doesn't let a command out of the sandbox: a detached one failed there all the same.
- **Where the hook doesn't run:** in a folder that isn't trusted, and in a worktree that lacks the file. It does run from a
  subfolder, and in a folder with no Git.
- **A hook that fails refuses the command; one that runs out of time lets it run.** So the time is 60 s, not the default 30,
  and the search is kept short in PowerShell, whose search goes back over what it has read: at most 50 options between two
  words of SessionsAI's own commands, and 400 characters between two words of a named one. Made-up commands of 80 to 200 KB
  took up to 7 s in PowerShell 5.1 and 4 s in 7 (`git -c git -c …` took over 75 s and 45 s before the limit of 50), and 400
  lines of `az` with a four-word command named 1 to 4 s. A named command of several words can still be made to take longer.
- **`matcher`** has to match the whole tool name. `write_powershell` and `write_bash` type into a shell that runs, so they are in
  it: a merge typed that way ran past a hook for `powershell` alone.
- **No double quote in the PowerShell command.** With the sandbox on, Copilot CLI on Windows takes them out. A hook that prints
  its JSON in quotes then prints something else, and the command runs, even on a `deny`.
- **What it searches** is the call's text after `toolArgs`, or all of it if that name isn't there. A `\n` in the JSON becomes a
  blank first. `test/vaultCopilotHook.test.js` runs it in the computer's own shells on ways to write a command that it has to
  catch and others it has to leave alone. It asks where a command is only mentioned as well: in quotes, or in the call's own
  description.
- **The commands named in an earlier run** are read back from `permissions.ask` in both settings files (`namedBefore`), so that
  whoever has the rules gets them in the hook too. Only a command with all the rules `namedRules` gives it counts. The offer
  names one of the other rules for Bash or PowerShell that the hook has no command for (`notCovered`). That runs in the
  extension, on rules that can come with a cloned repo, so it looks for a named command word by word and not with the hook's
  pattern: on a made-up rule, that took over 30 s for a command of six words.
- **The checksum** in its `env` says whether anyone changed the file. Unchanged, it is written again with the old and new
  commands, or by a newer SessionsAI. Changed, it is the user's.

`node scripts/check-copilot-ask-first.mjs` runs the hook in a real `copilot`, with a stand-in model, and looks in the repo
whether the branch was merged. It costs nothing. Run it when a new Copilot CLI is out: if the form of a hook's answer changes,
nothing asks, and nothing says so.

**Not covered:**

- **Arguments sent as a JSON string.** Copilot CLI 1.0.129 sends `toolArgs` as an object. GitHub's
  [tutorial](https://docs.github.com/en/copilot/tutorials/copilot-cli-hooks) and the cloud agent's
  [page on hooks](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-cloud-agent/use-hooks) show a string. In that,
  a command at the start of a later line isn't found (`cd x\ngit merge side`); one after `;` is (SA-901).
- **PowerShell in constrained language mode.** The hook's command fails there, so Copilot CLI would refuse every shell command.
  That was simulated, not seen in Copilot CLI.

**Not checked:** macOS and Linux with a real Copilot CLI (the bash command ran in Git Bash only); Copilot's cloud agent and VS
Code's Copilot sessions, which read the file too, by their documentation; the real judge's answer to such a question.

## The agent vault server (SA-431)

With `claudeSessions.agentVault.giveToSessions` on, every Copilot CLI process SessionsAI starts gets the bundled vault
server as `agent-vault`, as Claude Code's do (SA-430): `--additional-mcp-config @<file>`, first on the command line,
naming the same content-addressed config file under the extension's global storage (`src/vaultServer.ts`,
`src/vaultInjection.ts`). The `@` form keeps JSON off a command line a shell shim could rewrite.

- **Where:** the Chat here runtime and each process per message (`CopilotChatOptions.startWith`, asked at every start);
  Resume, Send to a terminal and Continue in New Session in Copilot CLI (typed lines); Continue in terminal (the
  terminal's own process). Not Copy Resume Command, `help config` or `skill list`.
- **Quoting:** through a `.cmd` shim that isn't npm's (`shell: true`) Node joins the arguments with spaces and quotes nothing, so the
  value goes as `"@<path>"` and only after `unsafeShellPath` passes it; `copilot.exe`, and node for npm's shim, get a plain `@<path>`. A typed line
  always has `"@<path>"`, since a bare `@word` is splatting in PowerShell. A Continue in terminal argument is checked too
  (a `.cmd` shim runs through cmd.exe) and the terminal quotes a path with a space itself.
- **New sessions** from Continue in New Session get `--session-id <uuid>` with the flag, so the server is recorded
  under the id the session will have.
- **The vault's rules (SA-523):** each of these processes also gets `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`, when the vault has
  a `PROTOCOL.md`. It names `copilot-instructions` under the extension's global storage, whose one file,
  `.github/instructions/agent-vault.instructions.md` (`applyTo: '**'`), tells the session to call `vault_get_protocol`
  before it first writes to the vault. Copilot CLI 1.0.123 adds it to the system prompt of new and resumed sessions, which
  it builds again at each resume: a resumed session's cached prompt is lost once when the text appears, changes or goes.
  - The variable is a comma-separated list. The user's own value goes first, and a storage path with a comma is skipped
    and logged. `TerminalOptions.env` wins over `terminal.integrated.env.*`, which wins over VS Code's own environment, so
    a terminal gets the setting's value with ours after it; VS Code fills in its `${env:...}` there too.
  - What a shell profile, or a terminal profile's own `env`, sets wins over all of these.
  - A terminal that Resume or Send typed into keeps the variable for whatever runs there next, so the text starts "If you
    have the agent-vault tools" and stays true for a vault without rules.
- **Status:** `session.mcp_server_status_changed` records (`copilotAgentVaultStatus`) set the Session details row's
  status, as Claude Code's `init` does.

**Checked 2026-12-10 with Copilot CLI 1.0.123 on Windows** (the user's own Copilot CLI home, a throwaway folder and a
throwaway vault, one premium request; the two session folders and six process logs the runs wrote were deleted
afterwards):

- `copilot --additional-mcp-config @<file> mcp list` lists the server under "User servers" as `agent-vault (local)`.
  The flag must come before the `mcp` subcommand. Copilot CLI takes type `stdio` (or `local`), so the entry is the one
  Claude Code gets.
- **The headless runtime applies it.** `copilot --additional-mcp-config @<file> --headless --no-auto-update --stdio`,
  `connect`, then `session.create` with no MCP field: `session.mcp.list` (an RPC the runtime answers) lists
  `{ name: "agent-vault", status: "connected" }`, and the session gets two ephemeral events,
  `session.mcp_server_status_changed` `{ serverName: "agent-vault", status: "pending" }` then
  `{ …, status: "connected", configSource: "user" }`. No `mcpServers` field in `session.create` is needed. The servers
  start lazily: here on the `session.mcp.list` call, in a chat at its first send.
- **Prompt mode:** the same records on stdout, plus `session.mcp_server_tools_loaded` `{ serverName, toolCount: 36 }`.
  With `--available-tools agent-vault --allow-tool agent-vault` and `--model=auto`, the model called
  `agent-vault-vault_list_projects` (`tool.execution_start` has `mcpServerName: "agent-vault"`,
  `mcpConfigSource: "user"`) and answered with the throwaway vault's one project key. `result.usage.premiumRequests`
  was 1. Two runs before it with a named model failed "not available" and cost nothing.
- `--session-id <uuid>` on a new session makes the session under that id (its session-state folder has that name), as
  1.0.123's help says. `--resume` is documented for existing sessions only.
- Shapes are in `test/fixtures/copilot-mcp-status/` (synthetic ids and text).

**An MCP call in the log (SA-741).** Copilot CLI names the tool `<server>-<tool>`, which can't be split: `a-b-c` can be
server `a` or `a-b`. In 1.0.123 the message's tool request and `tool.execution_start` both also have `mcpServerName` and
`mcpToolName` (the start has `mcpConfigServerName`, `mcpConfigSource` and `mcpTransport` too), and Session details and the
handoff take the server from `mcpServerName`. Copilot CLI's changelog has the names on `tool.execution_start` from 0.0.393;
a call without them lists no server. Not checked: what `mcpServerName` holds for a server whose name Copilot CLI changes
to make a tool name, and calls of GitHub's own server. Shapes are in `test/fixtures/copilot-cli-mcp/` (synthetic names,
ids and text).

## Long-lived modes: ACP and the SDK runtime (SA-344)

Chat here's prompt mode (above) cannot ask for approval, take a message into a running turn, or rewind. Copilot CLI has
two other ways to be driven that keep one process per session and can. Checked against GitHub Copilot CLI 1.0.123 on
Windows 11, 2026-12-08, in two throwaway folders: four sessions (two with no model call), four or five premium
requests, model `auto` (which picked `mai-code-2-flash`). The probes were small Node scripts in a temp folder. The
session folders, the six `~/.copilot/logs/process-*.log` files the runs wrote, the temp folders and the scripts were
deleted afterwards; `~/.copilot/session-store.db` may still list the sessions.

### The two modes

- **ACP, `copilot --acp`.** Documented (`copilot --help`, `copilot help acp`): an Agent Client Protocol server over
  stdio, newline-delimited JSON-RPC, meant for editors such as Zed and JetBrains IDEs. `initialize` (protocol version 1)
  answered `loadSession: true`, `promptCapabilities { image: true, audio: false, embeddedContext: true }`,
  `sessionCapabilities { close, list }`. `session/new` gave two config options, `mode` (Agent, Plan, Autopilot) and
  `allow_all` (Manual, Assisted, Allow All; Manual by default), and the slash commands as `available_commands_update`.
  No model list (as SA-334 found) and no `undo` or `rewind` command among them. `session/load` of an existing session
  replayed it as `session/update` notifications (`user_message_chunk`, `tool_call`, `tool_call_update` with a `diff`
  content block, `agent_message_chunk`), then answered with the config options. Copilot treats a client as automation
  unless `clientCapabilities._meta["github.com/copilot"].interactive` is `true`; the probe sent `true`. A client can
  also subscribe to `assistant.turn_start`, `assistant.idle` and `session.idle` through the same `_meta` (`events`),
  which then arrive as `github.com/copilot/sessionEvent` notifications.
- **The SDK runtime, `copilot --headless --stdio`.** Not in `copilot --help`. It is how `@github/copilot-sdk` (npm,
  MIT, "TypeScript SDK for programmatic control of GitHub Copilot CLI via JSON-RPC", 1.0.34 at the time) drives the
  CLI: `RuntimeConnection.forSpawnedStdio({ path })` spawns `copilot --headless --no-auto-update --stdio` and speaks
  JSON-RPC with `vscode-jsonrpc` framing, protocol version 4 (`SDK_PROTOCOL_VERSION`, which "must match the version
  expected by the Copilot runtime server"). Every session record reaches the client as a `session.event`
  notification, the `events.jsonl` shapes plus ephemeral ones. The probe loaded the copy of the SDK that ships inside
  the CLI install (`<copilot pkg>/<version>/copilot-sdk/index.js`), so SDK and runtime matched. The generated RPC types
  mark about 2,750 items `@experimental`, including the send mode and the rewind calls used below.

Both write the same `~/.copilot/session-state/<id>/events.jsonl` as prompt mode, so the sidebar and transcript readers
see these sessions as they see any other. An ACP-made session was resumed by the SDK runtime and loaded again over ACP
without trouble. Loading a session made in prompt mode was not tried.

### Approval requests

**Both ask, per tool call, and wait for the answer.** The prompt was "Create a file named hello.txt … containing just
the word hi" in the Manual permission mode.

- **ACP:** a `tool_call` update (`kind: "edit"`, `status: "pending"`, `rawInput` the `apply_patch` text), then an
  agent-to-client request `session/request_permission` with `toolCall { toolCallId, title: "Create file", kind: "edit",
  rawInput: { fileName, diff }, locations: [{ path }] }` and `options` `allow_once` ("Allow once"), `allow_always`
  ("Always allow") and `reject_once` ("Deny"). Answering `{ outcome: { outcome: "selected", optionId: "allow_once" } }`
  ran the edit; a `tool_call_update` followed with `status: "completed"` and a `diff` block (`path`, `oldText`,
  `newText`). The log had `permission.requested` and `permission.completed` around the call, as in prompt mode.
- **SDK runtime:** the session's `permissions.onRequest` handler got `{ kind: "write", toolCallId, intention: "Create
  file", fileName, diff, newFileContents, canOfferSessionApproval: true, fileEdits: [{ after: { path, content } }] }`
  and answered `{ kind: "approve-once" }`. The same `permission.requested` / `permission.completed` pair was logged.

So an approval card with the file's diff, as Claude Code tabs have (SA-123), has what it needs in either mode. ACP also
offers `ask_user` questions as `elicitation/create` form requests when the client advertises `elicitation.form`, and a
Plan mode through the `mode` option; neither was run here.

### Mid-turn input (Send now)

- **ACP has none.** A second `session/prompt`, sent when the first turn's `tool_call` arrived (before its permission
  request), **cancelled the running turn**: an `agent_message_chunk` "Info: Operation cancelled by user", and the first
  `session/prompt` answered `stopReason: "cancelled"`. The log has an `abort` record (`reason: "user_abort"`), no
  `tool.execution_complete` for the abandoned call, and then the second message as a `user.message` with
  `delivery: "queued"`, which ran as a new turn: the model did the first task again (it asked for approval again) and
  answered both. The session's running total was 2 premium requests after that, so the cancelled turn counted. That is
  Stop-and-send, not Claude Code's Send now (claude-stream-json.md section 1), which hands the message to the running
  turn at the next tool result.
- **The SDK runtime has it.** `session.send({ prompt, mode: "immediate" })` ("`immediate` interjects during an
  in-progress turn"), sent on the turn's `tool.execution_start`, was accepted at once. After the tool finished, the
  next model call of the same turn (same `interactionId`, no abort) began with a `user.message` with
  `delivery: "steering"`, and the turn's reply answered both messages. This matches Claude Code's Send now. The
  ordinary `delivery` values seen were `idle` (sent while nothing ran) and `queued`.

### Rewind and checkpoints

- **ACP has none.** No method in `initialize`'s capabilities, and no `undo` or `rewind` among the commands
  `session/new` lists, though `copilot help sessions` lists `/undo` (`/rewind`) for the interactive CLI ("Conversation
  only" or "Conversation + files").
- **The SDK runtime has it.** `session.history.listRewindPoints` lists each root user turn (`eventId` of its
  `user.message`, `userMessage`, `timestamp`, `canRestoreFiles`, `fileCount`, `linesAdded`, `linesRemoved`) and
  `fileChangeTrackingEnabled`. A steering message was listed as a point of its own. `session.history.previewRewind`
  and `session.history.rewind` take `{ eventId, mode }` with mode `conversation` or `conversation-and-files` (the
  generated type also names `conversation-only`; 1.0.123 refused it: "expected 'conversation' or
  'conversation-and-files'").
  - On a session made without file tracking (the ACP one), the preview said `available: false`, `reason:
    "file-change-tracking-disabled"`, and a `conversation` rewind to the third point answered `outcome: "success"`,
    `eventsRemoved: 18`. **`events.jsonl` was truncated in place**: that turn's records, its `session.usage_record`
    among them, were gone, and a later `session/load` over ACP replayed only the first two prompts. Rewinding again to
    the removed point failed: "is not a current root user turn". The file the rewound turn wrote stayed.
  - A session created with `filesystem: { trackFileChanges: true }` listed its turn with `canRestoreFiles: true`; the
    preview listed the created file (`changeType: "created"`), and a `conversation-and-files` rewind answered
    `restoredFiles: [<path>]` and deleted the file. The session folder then had a `rewind-file-snapshots` folder.
    Tracking "cannot reconstruct changes from earlier untracked turns", so it has to be on from a session's first turn.
    Whether sessions made in prompt mode or in the interactive CLI track file changes was not checked.

Truncation matters to the readers: the log loses records, so a transcript open at the time must reload rather than
append, and usage from the removed turn's `session.usage_record` is gone, while the next `session.usage_checkpoint`
still carries the session's running total. The gap fill in "Usage records" above would put that cost back as a gap.

### What moving Chat here would cost

Both modes keep one `copilot` process per tab, as Claude Code tabs do, so the per-message spawn, `--resume`, the
allowance flags and the `result` line would go, and with them much of `src/copilotChat.ts` (about 1,300 lines). The
tab would read the session's records from the process instead, which the readers already parse.

- **ACP:** documented and meant for third-party clients, plain newline-delimited JSON-RPC that needs no dependency, and
  gives approval cards with a diff, questions, and Plan mode. It gives neither Send now (a message sent mid-turn cancels
  the turn and costs another premium request) nor rewind. Its updates are ACP's own shapes, not the log's, so the tab
  would map them, or reload the log, which the CLI keeps writing.
- **SDK runtime:** gives all three. But the flag is undocumented, most of the surface is marked experimental, and the
  protocol version has to match the CLI's. Using the npm SDK means a runtime dependency that pulls in `koffi` (a native
  FFI module, for the in-process transport) as well as `vscode-jsonrpc`, `zod` and `lossless-json`, which has to
  survive the esbuild bundle and may change with each CLI release. Loading the SDK copy inside the user's CLI install,
  as the probe did, matches versions but depends on an install layout nobody promises. File rewind needs
  `trackFileChanges` from a session's first turn, so it would work only for sessions the tab itself started.

Not checked: Stop (`session/cancel` over ACP, `session.abort` in the SDK), how either mode behaves while a terminal
`copilot --resume` holds the same session, a declined permission, and macOS or Linux. (SA-395 since checked the SDK
runtime's Stop and declined permissions; see "Long-lived chat" above. Its kill path on macOS and Linux is the same
process-tree kill as a per-message turn's, not checked with the real CLI there.)

## Forking a session (SA-735)

What the SDK runtime's `sessions.fork` does, for **Fork session** and **Fork from here** on Copilot CLI sessions
(SA-738). Checked 2026-12-29 with Copilot CLI 1.0.123 on Windows 11, through `src/copilotRuntime.ts`. **No message was
sent, so no model ran.** The sessions were made-up `events.jsonl` folders with two typed prompts, a steering message, a
subagent, usage records, a shutdown, a resume and a third prompt, and sessions from `session.create` that were never
sent to. `COPILOT_HOME` and `COPILOT_CACHE_HOME` were in a temp folder, with `remoteExport: false` so that nothing was
synced. Each answer says how it is known: **run**, **read** (the CLI's types, help and changelog) or **inferred**.

### In short

- **It works with no model call and without the original being open.** It writes the new session at once, in under a
  second, and answers `{ sessionId, name }` (run).
- **To fork just before a message, `toEventId` is that `user.message` record's own `id`.** Everything before it is kept
  (run).
- **Usage records are copied with the original's accounting ids**, so the Overview already counts them once. The one
  exception is a stretch of a log with no usage records (run).
- **The origin is in the log**, in words: a `session.info` record with `infoType: "fork"` (run).
- **The original's `events.jsonl` stays the same only when the original is not open in the runtime that forks it**
  (run).

### The call

`sessions.fork { sessionId, toEventId?, name? }`, marked experimental. The types of 1.0.116, 1.0.117, 1.0.122 and
1.0.123 all have it (read), so the versions Chat here's runtime accepts should too. `/fork` in the terminal makes the
same call (read).

| The original | Result | How known |
|---|---|---|
| Not open anywhere | works | run |
| Resumed in the same runtime, idle | works, and **writes to the original's log**: its pending `session.resume`, then a `session.info` "Forked this session into …". Closing the session then adds a `session.shutdown` | run |
| Resumed in another process, idle | works, and leaves the original's log alone | run |
| Created and never sent to, same runtime | works: a fork with `session.start` and the fork record only | run |
| Created and never sent to, another process | refused: it has no log yet | run |
| In the middle of a turn | `/fork` does it since 1.0.88 (read). The call was not run on a live turn. A log that stops at a running tool call forks as it is: no result is made up for the call, not even when the fork is resumed | see "Needs a real turn" |

A 30 MB log took 0.7 s, a small one 0.2 to 0.5 s (run). Two calls at once make two forks, so a double click has to be
stopped by the caller (run).

### Where to cut

`toEventId` is exclusive, and it is a record's `id`, not the `messageId` in its `data` (run):

| `toEventId` | The fork ends with |
|---|---|
| A typed prompt's `user.message` | the turn before it, with its usage records and checkpoint |
| The first prompt after a resume | the `session.shutdown` and `session.resume` before the prompt |
| A steering message | the running turn up to there: the tool call before it with its result, without the message |
| The first prompt | `session.start` alone: an empty session, and no error |
| A subagent's record, or one between a tool call and its result | cut there too, with the subagent or the call left open. No typed prompt or steering message in the made-up log falls there |
| A prompt before a compaction | the turns before it, without the compaction record and its checkpoint file |
| The first record | refused |

`null` counts as no point: **the whole session is forked.** So a message whose id is not known has to be refused, never
sent without a point. Our transcript entries do not carry the record's `id` for a Copilot CLI prompt today; the parser
has to hand it out.

What is refused (run). Nothing is left behind, and every error but the last has code -32603, with `Request sessions.fork
failed with message: ` before the text:

| Case | Error |
|---|---|
| No such session, one with no log yet, or an older flat `<id>.jsonl` | `Cannot fork session <id>: no persisted or in-memory events found` |
| No such event, or an empty string | `Event <id> not found in session <id>` |
| The first record | `Cannot fork: truncation to the specified event would result in an empty session` |
| A broken line anywhere in the log, half a last line included | `Failed to load session events: …` |
| A name with `"`, a control character, a space at either end, over 100 characters, or empty | `Session name must not contain double quotes.` and the like |
| **A method the CLI does not have** | `Unhandled method <name>`, code **-32601** |

The last was run with a made-up method name on 1.0.123; that an older CLI answers a missing `sessions.fork` the same way
is inferred. Half a last line is what a reader can meet while another process writes the log, so that error is worth one
retry (inferred). A record of a type the CLI does not know is copied, not refused. The call also takes logs that
`session.resume` then refuses as corrupted, such as one whose record ids are not UUIDs (run), so a fork that was made
can still fail to open.

### What the fork holds

All run, on the made-up sessions:

- **`events.jsonl`:** the records up to the cut with their own `id`, `parentId` and `timestamp`. Only `session.start`
  changes (the new `sessionId`, and the fork's own `startTime` and `timestamp`), and the `checkpointPath` of a
  `session.compaction_complete`, which then names the fork's own folder. One `session.info` is added at the end.
- **Usage records, checkpoints and shutdowns** are copied as they are, `accounting.sourceSessionId` still the
  original's. `session.usage.getMetrics` on a resumed fork gives the totals of the copied records, also for a cut one.
- **`workspace.yaml`:** a new `id`, `created_at` and `updated_at`, and `fork_count: 0`. The folder, branch and
  repository are kept. The `mc_*` keys (GitHub sync) are not copied. Nothing in it names the original.
- **Name:** the one given, with `user_named: true`. With none, `<original's name> (fork)`, then `(fork 2)` and so on,
  with `user_named: false`, cut to 100 characters. The number comes from the original's `fork_count`, which goes up.
- **Model and effort:** those the session was on at the cut.
- **`session.db` (the to-do list), `plan.md` and `files/`:** copied as they are now, **not as they were at the cut**.
- **Rewind:** tracking stays on, but the snapshots are not copied. The copied prompts are rewind points for the
  conversation only (`canRestoreFiles: false`).
- **Not copied:** `inuse.*` locks, `vscode.metadata.json` and files Copilot CLI does not know.

**The original** keeps its log byte for byte, unless it is open in the forking runtime (above). In `workspace.yaml` only
`fork_count` changes, and with a `name` in the call not even that.

### Where the origin is

The added `session.info` is the only place in the fork's folder that says so, and it is text, not fields:

```
Forked from "<name>" (<original id>) as "<fork's name>" (<fork id>).
Forked from "<name>" (<original id>) before event <event id> as "<fork's name>" (<fork id>).
Forked from <original id> as "<fork's name>" (<fork id>).          (an original with no name)
```

`SessionInfo.forkedFrom` can be filled from it. This matched all 43 forks made here, forks of forks and names with
quotes and brackets included:

```js
/^Forked from (?:"(?:[^"\\]|\\.)*" \()?([0-9a-f-]{36})\)?(?: before event \S+)? as "(?:[^"\\]|\\.)*" \(([0-9a-f-]{36})\)\.$/
```

- Take the last such record **whose second id is the session's own**. A fork of a fork also holds the first fork's
  record.
- `Forked this session into …` has the same `infoType` and is in the **original's** log. It does not make that a fork.
- With `forkedFrom` set, `src/forks.ts` works as it is: it looks an original up among sessions of the same tool.
- **A rewind can lose it.** Rewinding a fork to a copied prompt cuts the log there, and the fork record goes too. Then
  nothing says it is a fork.
- The wording is Copilot CLI's own and may change. A text that does not match has to mean "no fork", not an error.

### What our readers make of it

Run with `parseCopilotSession`, `countedOnce` and `buildOverview` on an original, its fork and a fork of that:

| | Today |
|---|---|
| Cost in the Overview | **counted once**, in the original, also with no `forkedFrom`: the key is `sourceSessionId` and `sequence`, and the original's `session.start` is the older |
| Cost of a stretch with no usage records (1.0.92, or a first 1.0.93 segment) | **counted twice**: that gap has no id to match on |
| Prompts in the Overview | the fork's copied prompts count again, as a Claude Code fork's do |
| The fork's own cost, AI credits, premium requests and tokens (card, details, transcript) | include what it inherited, as for Claude Code |
| Sidebar | a card of its own. It starts at the first copied prompt and was last active when it was forked |
| Transcript | the copied messages; the fork record is not shown |

The gap can be fixed by giving it an id from the checkpoint or shutdown record it came from, whose `id` a fork keeps,
and the model.

### Recommendation for SA-738

**Fork when the first message is sent, not when the tab opens.** The call writes a session at once, so a tab opened and
closed would leave a card behind. Until then the tab can show the original up to the cut.

1. Start the tab's own runtime and call `sessions.fork` there. Do not resume the original in it, and do not use the
   runtime of a tab that has the original open: that would write to its log.
2. Always pass a `name`, such as `Fork: <title>`, with quotes and control characters taken out, trimmed, and at most 100
   characters.
3. Remember the new id at once, then `session.resume` it with what Chat here always passes, set the model, and send. If
   that turn fails, the next try goes to the same fork and does not make a second one.

**Refuse,** before anything is made:

- a chat that runs one process per message (it has no runtime), and a CLI that answers -32601. Both get a plain message;
- a message whose record `id` is not known, since leaving the point out forks everything;
- **Fork from here** on the first prompt: the fork would be an empty session, so New Session is the better offer;
- an older flat session, and one that was never sent to.

A `Failed to load session events` error is worth one retry, then a message that the original's log cannot be read. Say
that the to-do list and the plan are today's, not those of the chosen message.

**To undo a fork nobody used,** `session.delete { sessionId }` in the same runtime removes its folder, also while it is
open there (run). It is needed only when the first message was never taken, and only if the tab is then closed. Two
guards:

- Delete only an id that this tab's own `sessions.fork` returned, and only while its log has no `user.message` after the
  fork record. **The call deletes any session, for good.**
- Do not count on Copilot CLI to protect a session in use. It refuses one with a live `inuse.<pid>.lock`, but a session
  that was resumed and not sent to had no lock, and `sessions.bulkDelete` from another process deleted it.

### Needs a real turn

Two typed prompts and one steering message, on a cheap model, would answer all of these:

1. In a scratch session, a prompt that runs a slow command, with a steering message sent meanwhile. Fork it during the
   command, from the same runtime and from another, whole and before the prompt. After the turn, fork before the
   steering message. This shows whether a live turn can be forked, what the fork holds of it, whether the original's
   turn goes on undisturbed, and where a real steering record sits.
2. One prompt in the whole fork from step 1. This shows what the model makes of the tool call left open, whether the
   fork's own usage records carry its own id, whether its next checkpoint includes the inherited total, and how much of
   the first request comes from the prompt cache.

Not checked: macOS and Linux, a fork of a synced session, and a real log with tracked file edits.

## Rename (SA-342)

**Checked 2026-12-08 with Copilot CLI 1.0.123 on Windows**, with `--model auto`: one throwaway session in a temp
folder, three `-p` runs, then the session folder deleted.

What Copilot CLI offers:

- No rename from outside a session. `copilot sessions` has only `import`. `/rename` ("Rename the current session, or
  auto-generate a name") works only in an interactive session, and `-p` runs no slash commands, so `-p "/rename x"`
  would only send that text to the model. `-n/--name` names a new session only.
- The name lives only in `session-state/<id>/workspace.yaml`: `name:` and `user_named: true` for a name the user gave
  (`false` for one Copilot CLI generated). No event in `events.jsonl` records a rename, and `session-store.db`'s
  `sessions` table has no name column.
- While a `copilot` process has the session open it holds `session-state/<id>/inuse.<pid>.lock` (and an
  `inuse.<pid>.hold` beside it). Both were gone once each `-p` run ended.

What the check showed:

- A name written by `renameCopilotSession` (`name: "sa342 probe: renamed #2 \"q\""`, a YAML double-quoted string)
  survived `--resume=<id> -p`, and `--resume "<that name>" -p` found the same session. So Copilot CLI reads the
  double-quoted form.
- In `-p` runs Copilot CLI did not rewrite `workspace.yaml` (its `updated_at` stayed the same through all three runs),
  so a hand edit made during a run survived it. An interactive session was not tried in this check; one updates the file's
  `updated_at` as it goes (seen while planning this), so it keeps its own copy of the name and could write it back.

So Rename Session (`src/copilotRename.ts`):

- refuses while any `inuse.<pid>.lock` in the session folder names a live process (`process.kill(pid, 0)`; a lock
  left by a crash names a dead one and is ignored), and says to use `/rename` in Copilot CLI. That covers a terminal
  Resume and Continue in terminal. The check runs again just before the write.
- ends this window's Chat here chat with the session first, when it is between turns (SA-407): its runtime holds the
  lock until the chat ends (see "Long-lived chat"). The chat ends as Continue in terminal ends it (`session.detach`,
  `runtime.shutdown`), so the runtime has let go before the write and cannot put its copy of the name back; the tab
  stays, and its next message starts a new runtime. While a reply runs (`chatReplying`, also an ended chat still
  finishing one) the rename is refused with a message naming the tab, before the name box and again after it
  (`chatStepBeforeRename`). With something running in the background, which ends with the chat, it asks first.
- rewrites only the `name` line (with any indented continuation lines of a block or multi-line value) and
  `user_named`, adding either one at the end if it is missing, and leaves every other line, their order and line
  endings alone;
- writes a temp file in the same folder and renames it over `workspace.yaml`, so no reader sees half a file;
- does nothing for an older flat session (`session-state/<id>.jsonl`), which has no `workspace.yaml`.

Not covered: Copilot CLI starting on the session in the few milliseconds between the last lock check and the rename.
The worst case is that Copilot CLI writes its old name back later; nothing else is lost.

## Real work on a paid plan (SA-677)

A test run, not a build, on 2026-12-29: Copilot CLI 1.0.123 on Windows 11, the extension at `febdbd1`, VS Code 1.151.1,
and an account on a paid Copilot plan. Nothing was fixed. The work was a small throwaway repo with three failing tests:
read the code, change two files, run the tests. Every session, log and setting was in a sandbox made by the e2e harness,
with the real `copilot` in place of the stand-in, and `COPILOT_HOME` and `COPILOT_CACHE_HOME` in the sandbox (the login
works there).

**Cost:** 21.3 AI credits by Copilot's own logs, which also count 48.3 premium requests (a plan bills one or the other).
A one-word answer from `claude-sonnet-5.5` cost about 5.9 credits, and the first request of a `gpt-6.1-sol` session 4.7. A turn
on `gpt-6-luna` cost well under one.

**Models:** `claude-haiku-4.5`, `claude-sonnet-5.5`, `gpt-6-luna`, `gpt-5.6-luna` and `gpt-6.1-sol` ran.
`claude-mythos-5` was refused. No Opus, Gemini or Grok model was tried.

"Luna" below is `gpt-6-luna` at Low, and "Haiku" is `claude-haiku-4.5`.

| Tried | Model | What happened |
|---|---|---|
| New Session, Chat Here, several turns | Haiku, then Luna | Worked. |
| Change the model and effort part way | Haiku to Luna; Auto to Sonnet at Medium and back | Worked. Each request ran on what was picked. |
| Auto | `mai-code-2-flash`, picked by Auto | Worked. The model button's tooltip names the model. |
| A model the account lacks | `claude-mythos-5` | Refused. The tab says so, goes back to Auto and returns the message. |
| An effort the model lacks | Haiku at High | Refused at `session.create`. Effort back on Default, message returned. |
| Reopen a session after closing VS Code | Luna | The chat carried on. The effort button says Default, but the session still runs at Low (SA-695). |
| Ask me: allow an edit, View diff, deny a command | Haiku | Worked. |
| Ask me: Deny with note, Allow for this session (edits, a command), a command not covered by it | Luna | Worked. Copilot followed the note, and only the last one asked again. |
| Ask me: an MCP tool, a web page | Luna | One card each. |
| Ask me: read a file outside the folder | Luna | Two cards that look the same, for one call (SA-696). |
| Read only, Allow edits, Allow all tools | Luna | Each let through and declined what it should. The tab says which mode would allow a declined call. |
| Stop during a reply, a command, a waiting card | Luna | Stopped each time, and the chat went on. The part of the reply already written is not in Copilot's log, so it goes from the page. |
| Queue messages; change one, remove one | Luna | Worked. |
| `@` menu | Luna | Worked. |
| `/` menu and a repo's skill | Luna, Haiku | Offered before a tab's first turn only, and never ran in Chat here. Worked in the terminal. Fixed since (SA-691). |
| To-do list | Luna | The panel followed each step. Session details keeps the list. |
| Subagents: one waited for, two in the background, one that asks to write | Luna | Worked. The card says a subagent asks. |
| Copilot's `ask_user` tool | Luna | Not there in Chat here; Copilot says so. Added since (SA-746). |
| Continue in terminal between turns, and during a reply with Stop It Now | Luna | Worked. |
| Back to chat here | Luna | The first message, if sent within 10 s, asks if the session is open elsewhere (SA-693). During a reply, the reply is lost (SA-694). |
| Continue in New Session from a Claude Code session (synthetic) into Copilot CLI | Luna | Worked, with a typed model and Low. |
| Continue from a Copilot CLI session to Claude Code, in a terminal and in Chat here | stand-in `claude` | The handoff arrives, but left out files changed with `apply_patch` (fixed since, SA-692). |
| Send into the same session in a terminal | Luna | Worked. The chat is ended first, after asking. |
| Send with a model and effort, same session | `gpt-5.6-luna` at Low | Worked. |
| Send to a new session with a handoff | Default (`gpt-6.1-sol`) | Started and read the handoff. The window was closed before it answered. |
| Rename with an idle chat | Luna | Worked, and the next message kept the name. |
| Close the tab during a reply | Luna | The reply finished in the log. |
| Sidebar, search, Session details | all | `file:`, `skill:`, text and `source:` found the sessions. Files changed left out `apply_patch` files (fixed since, SA-692), and those rows name no file (SA-697). |
| Cost and tokens | all | Session details and the Overview matched Copilot's log. |

**Why skills didn't load.** The chat opened its sessions without `enableConfigDiscovery`, which the SDK's types give as
`false` by default. The runtime then loads no skills or custom agents but the built-in ones. "Folder trust" above has what
the chat passes since SA-691.

**Not tried:** macOS and Linux; an npm install of Copilot CLI; a large repo or a long session (so no context
compaction); a write or a command outside the folder; typing a model in the chat's own model picker; moving the terminal
between panels; the sidebar's own Resume; End chat during a reply; hooks and plugins; the agent vault server; VS Code Chat as
a target; New Chat here session from the message box; a real Claude Code session. Agent roles were checked in SA-676.
Known gaps were left alone: Send now (SA-391), rewind (SA-392), the account's own model list (SA-393), editor context
(SA-356) and images (SA-109).
