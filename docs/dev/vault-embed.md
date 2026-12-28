# The vault embed bundles in `vendor/vault/`

SessionsAI ships the agent vault's MCP server and host code as pre-built files. The todo-vault repo builds and
smoke-tests them, and attaches them to the GitHub release of each `v*` tag. SessionsAI copies one release's files into
`vendor/vault/` and commits them. The decision behind this (one extension, copied build) is in
[`vault-integration.md`](vault-integration.md).

## What is in the folder

`scripts/sync-vault.mjs` writes these files. `embed-manifest.json` lists the others, so always go by the manifest
rather than this table.

| File | What it is | In the `.vsix` |
| --- | --- | --- |
| `mcp-server.cjs` | The vault's MCP server, with everything bundled in. Runs as `node mcp-server.cjs [vaultDir]`, or under VS Code's own runtime with `ELECTRON_RUN_AS_NODE=1`. | yes |
| `host.cjs` | The vault's `VaultService`, its only runtime export. | yes |
| `rules.cjs` | Pure ordering, form, link-row and open-target rules plus the vault's constants. It has no Node built-ins, so it also works inside a webview bundle. | yes |
| `host.d.cts`, `rules.d.cts` | TypeScript types for `host.cjs` and `rules.cjs`, kept beside them so TypeScript finds them. | no, they are only for compiling |
| `THIRD-PARTY-NOTICES.txt` | The licences of every package bundled into the files above. It travels with them. | yes |
| `embed-manifest.json` | `manifestVersion`, `version`, `sha`, `dirty`, `builtAt`, `node`, and `files: [{ name, bytes, sha256 }]`. | yes |

The full contract (exports, manifest fields, Node target) is `EMBED.md` in the todo-vault repo.

## Where the release is pinned

The tag is in `package.json`:

```json
"todoVault": { "release": "v0.16.0" }
```

A test checks that the committed folder is that release: the manifest's `version` matches the tag, every file's size
and SHA-256 match the manifest, and no file the manifest does not list is in the folder.

## Moving to a new vault release

1. Change `todoVault.release` in `package.json` to the new tag, for example `v0.17.0`.
2. Run `node scripts/sync-vault.mjs`. No token is needed: both repos are public.
3. Compare `src/webview/flatBlocks.ts` and the extension list in `src/webview/extensions.ts` with the new release's
   `flat-blocks.ts` and `description-document.ts` (`apps/desktop/src/renderer/src/`), which the embed does not ship.
4. Run `npm test`, and `npx vsce ls` to see what the `.vsix` would contain.
5. Commit `package.json` and `vendor/vault/` together.

The script downloads `embed-manifest.json` from the release first, then every file it lists, from
`https://github.com/rellik92j/todo-vault/releases/download/<tag>/<name>`. It checks each file's size and SHA-256
against the manifest, and writes only when every file checks out. On a missing file, a mismatch, a manifest for a
different version than the tag, or a manifest it does not understand, it stops and leaves `vendor/vault/` as it was.
When it does write, it replaces the folder's contents, so a file a newer release drops does not linger.

It ignores manifest fields it does not know, and refuses a `manifestVersion` higher than the one it knows (1). todo-vault
raises `manifestVersion` only when it renames or removes a file or field. Adding one does not raise it. If the script
refuses a newer `manifestVersion`, read todo-vault's `EMBED.md` for what changed, update `scripts/sync-vault.mjs` and
`scripts/check-package.mjs` to match, and raise `KNOWN_MANIFEST_VERSION`.

Never edit the files by hand or commit a local build: the test above fails on any byte that differs from the manifest.
`.gitattributes` marks the folder `linguist-generated` (folded in GitHub diffs) and `-text`, so git never rewrites line
endings and breaks the hashes.

## Packaging

`.vscodeignore` leaves out the `.d.cts` files. `scripts/check-package.mjs` reads the committed `embed-manifest.json`
and fails packaging if the manifest, the notices or any file the manifest lists (other than the type files) is missing
from the `.vsix`, or if a type file would ship.

## `rules.cjs` in the description editor

`src/webview/descriptionEditor.ts` is a formatted (tiptap) editor for an item's description, bundled for a page as
`dist/webview/descriptionEditor.js`. The item panel's page (`media/vaultItem.js`) loads it the first time a description
is edited as formatted text. It has the grammar and the mapping to the editor's document from `rules.cjs`, which is
bundled into it, so a new release changes this editor too.

- **`openDescription(source, options)`** gives `{ editor, text }`, or `{ reason }` when the text has to be edited as
  Markdown. It opens a text only if core writes it back with the same lines, blank ones apart. That is checked on the
  text, and again on the loaded editor before it is put in the page. A table, a rule or an underlined heading doesn't
  open either: core keeps their lines, but the editor would show the characters. `options.doc` is the document of an
  earlier editor on the same `source`, to go on from.
- **`text()`** is the Markdown to save. With no edit it is `source` itself. After one, `src/webview/keepSpacing.ts` puts
  the file's own blank lines back wherever the lines around them are unchanged. If core would read the result
  differently from the editor's own text, only the blank lines away from the change are put back, and if that still
  differs, none are.
- **Why blank lines are kept:** core writes one between blocks, and `Done when:` usually has its list on the next line.
  Of the 809 descriptions in the vault SessionsAI is planned in, 4 come back from core exactly and 731 open this way.
- **`isEditorKey(event)`** says which keys the page has to stop at the editor. VS Code's script in a webview listens on
  the window and passes every key on to its key bindings, even one the page has used, so without that Ctrl+B also
  toggles the side bar and Ctrl+Z undoes twice. It opens a clicked link in the same way, so the page stops those clicks.
- **One mark at a time.** Bold, italic and link exclude each other, since the grammar can't nest them. Use the editor's
  commands, not `editor.can()`: it says no to a mark that would take another's place.

## Using `host.cjs` in the extension host

`src/vaultHost.ts` (`AgentVaultHost`) is the one place that loads `host.cjs`. There is one per window, made at
activation, and making it loads nothing.

- **Loaded on first use.** The first `acquire()` that has a vault to open loads `host.cjs` and `rules.cjs` from
  the extension's folder by a computed path, so esbuild leaves them out of `dist/extension.js`. The activation test
  checks that neither is loaded at activation and that the bundle holds no `VaultService`.
- **Types only from the `.d.cts` files.** `src/vaultHost.ts` imports the named types (`Item`, `Status`, `VaultService`
  and the rest) with `import type` from `../vendor/vault/host.cjs` and `rules.cjs`. Both compilers erase those imports;
  a value import there would pull the whole core into the bundle.
- **Git stays in the vault's repository (SA-554).** Core runs `git` with the environment of the process it is in, so a
  variable that names another repository, such as the `GIT_INDEX_FILE` Git gives its editor, would send the vault's
  commits there. `requireOnOwnRepo` (`src/vaultGitEnv.ts`) loads `host.cjs` with an `execFile` that leaves those
  variables (`REPO_VARS`) out, and the ones in the next point. The extension host's `process.env` is every extension's and is never changed. For the
  server, a session's entry starts `dist/vaultServerMain.js`, which removes them from its own process and then loads
  `mcp-server.cjs`: an entry's `env` can set a variable but not take one out, and Git fails on an empty one.
  `test/vaultGitEnv.test.js` tries every variable on both, and fails when a pin starts processes some other way.
- **Its commits keep the vault's own author, time and hooks (SA-570).** Git 2.55 gives the editor and the hooks of a
  `git commit` `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL` and `GIT_AUTHOR_DATE`, always all three; those of a command run as
  `git -c …` `GIT_CONFIG_PARAMETERS`; and those of `git rebase --committer-date-is-author-date` `GIT_COMMITTER_DATE`,
  the time an item's history shows. A `pre-receive` hook gets `GIT_QUARANTINE_PATH`, with which every commit fails; no
  editor was seen to get it. All are left out, except that a name and email with no `GIT_AUTHOR_DATE` are the user's own
  and are kept. So is what a user sets for all of their Git use (`GIT_COMMITTER_NAME`, `GIT_CONFIG_COUNT`,
  `GIT_CONFIG_GLOBAL`), and what Git sets but changes no commit (`GIT_PREFIX`, `GIT_REFLOG_ACTION`, which only words the
  reflog). Creating a vault is refused with a repository variable set, but not with these: they name no repository,
  so leaving them out is enough.
- **The folder.** The same `claudeSessions.agentVault.folder` setting and check as the vault server. A folder with no
  `PROTOCOL.md` opens only if the user already chose Use It for it; nothing here asks. A refused folder leaves the host
  in state `refused`, with the reason the views show.
- **Watching.** A view holds the vault with `acquire()` and disposes the hold when it stops needing it. The vault is
  opened, and watched, while at least one hold is out.
- **Closing (v0.13.0).** The last release, a change of the folder setting, Retry, `dispose()` and the extension's
  `deactivate` each call `VaultService.close()` and wait for it: it stops the watcher, then waits for every write,
  reload and git process already started, so nothing still works in the folder afterwards. A closed service is final,
  so the next open makes a new one, and its synchronous readers throw. `AgentVaultHost` therefore leaves state `open`
  and lets go of the service before it closes it: a view or panel refresh that arrives late gets the host's own "not
  open" or "still opening", never the closed service. That also refuses a write, so code that reads and then writes
  takes its own hold for the whole of it (the item panel's edits, Start a Worker): the view it was started from may be
  hidden or closed in between. No hold outlives `dispose()`, so it first lets the reads already queued finish, and a
  save re-reading its item as the window closes is still written. A host.cjs without `close`, `getDependencies` or `refresh` fails to
  compile here, and at run time leaves the host in state `failed`, naming what is missing.
- **Dependencies** come from `VaultService.getDependencies` (v0.13.0), the function behind `vault_get_item`'s
  `dependencies` and `dependents`. Its rows have no item type, so `AgentVaultHost` looks each key's item up.
- **Every item, not the first 500.** Since v0.13.1 `VaultService.snapshot()` holds every item, so
  `AgentVaultHost.snapshot()` and `onChanged` hand on core's list as it is. `listItems` still returns 500 at
  most per call, so `ready()` pages through it, with nothing awaited between two pages, so no write or reload can move an
  item from one page to another. `test/vaultOver500.test.js` fails if a pinned release stops the snapshot at 500 again.
- **An item is read-only (v0.14.0).** Core keeps an item whose file has not changed, so it is the same object in every
  snapshot and in what `item()` and `items()` give. A list on it sorted in place, say, would show in every view until
  the file changes. The view, tab, panel and search models copy what they arrange; a test in `test/vaultItems.test.js`
  builds them from frozen items.
- **The same `updated` does not mean the same item (v0.15.0).** Ranking one item can give others a `rank`, and those keep
  their `updated`. Nothing here takes an equal `updated` for an unchanged item: the panel compares the whole item to
  decide whether to read its history again. It does use `updated` to tell that a change is not committed yet, so a `rank`
  given to an item by another process can be missing from its open history until the item changes again.
- **`changed` says that something changed, not how often (v0.14.0).** One can follow `open()` by itself, for a change made
  before the watcher was ready, and one can carry several changes. The listeners here redraw from the snapshot they get.
- **What could not be read (SA-526).** Core mostly says so in `errors` and goes on. A file that failed leaves its item out;
  an `items/` folder that could not be listed leaves every item as it was. So `AgentVaultHost.fresh()`, the check before a
  write, fails when the folder could not be listed or `items/<key>.md` could not be read, rather than call the item gone or
  take an old copy for the one on disk. The one it misses is an item whose file is not named after its key: if that file
  can't be read, the item is said to be gone. Nothing is written then either. Removing a worker's worktree reads its
  item's status the same way, and the offer to remove some looks for the folder error itself. v0.15.0 changes none of
  this: `refresh()` still reports such an error rather than failing, and core's new refusal (below) guards only a write.
- **The snapshot never goes to a webview.** It grows with the vault, descriptions and comments included. The Agent
  Vault view gets a row per item without them (`buildVaultView`), and an item panel gets its own item
  (`buildItemModel`). `scripts/measure-vault-view.mjs` times a refresh of the view on a synthetic vault and prints the
  size of the snapshot and of the view's message; nearly all of the time is core reading the files.
- **Writes** go through `VaultService`, which queues them and reloads before writing, so fields SessionsAI does not
  know are kept.
- **A write to an item whose file can't be read is refused (v0.15.0, TV-127).** Core finds that out under the write lock,
  leaves the file byte for byte as it was, and rejects with a `VaultError` that names the file and the reason. There is no
  code to test for: `coreErrorText` passes the message on as it is, to the warning and, for an item panel, to the page. It
  covers a file that breaks after `fresh()` has read it.
- **One service per vault, so a queued write stays in its own.** Since v0.15.0 (TV-128) core sends a queued write to the
  vault that was open when it was called, even if the same service opens another before its turn. `AgentVaultHost` does not
  depend on that: it makes a new service for each opening, and closes the old one, its queued writes done, before it makes
  the next. For the same reason it does not read a snapshot's `opening`, which starts at 1 in every service, so it is
  always 1 here: a closed service sends no `changed`, and `snapshot()` and `fresh()` fail if their service was let go of
  meanwhile. Code that opens a second vault on one service would have to compare it.
- **Signed comments.** The item panel's composer adds comments through `AgentVaultHost.addComment(key, body, author)`,
  signed with `claudeSessions.agentVault.commentAuthor` (application scope, default `user`; blank, `me` and over 120
  characters are refused before anything is written), since a comment signed "me" breaks the vault protocol's signing
  rule. The author is a required third argument passed to `VaultService.addComment`, which only the v0.12.0 types
  declare, so the call does not compile against v0.11.0's, whose host stored every author as "me" (TV-75). There is no
  runtime version check: host.cjs and `embed-manifest.json` ship together, and `test/vaultItemEdits.test.js` holds the
  vendored manifest to `SIGNED_COMMENTS_SINCE`, while `test/vaultHost.test.js` reads a comment back from disk through
  the real host.cjs and checks its author.
- **The write lock (v0.12.0).** Every write takes a cross-process lock, the folder `.write-lock/` at the vault root,
  and re-reads the items it changes under it. So SessionsAI's host and the bundled MCP server it gives to sessions
  are locking writers, and another writer on 0.12.0 or later can no longer revert their fields (TV-79). A write
  waits up to 30 s for the lock, then fails with a `VaultError` that says so and names the folder; a lock left by a
  crashed writer is broken once it is 15 s stale. The item panel shows that refusal through `coreErrorText` as it
  is, and a write still running after a second shows a progress notification (`withSlowNotice`) until it ends.
  Core's watcher watches only `items/`, `projects/` and `scratch/`, so taking and releasing the lock never reloads
  the vault or redraws a view. A writer older than 0.12.0 takes no lock and can still revert a field.
- **What a wait on the lock holds up.** Every call into the service is async, so the extension host never blocks. A
  read (`snapshot()`, `fresh()`) queued behind this window's own write waits with it, while that write's progress
  notification shows; a folder change or a close waits too, and the view shows its opening state. Since v0.13.0 a
  `load()` can itself wait for a write in the same process (TV-84), but `VaultService` runs loads and writes one at a
  time, so the host never meets that; the bundled MCP server can.
- **The item panel's edits** (`src/vaultItemPanel.ts`, checks in `src/vaultItemEdits.ts`). Status, priority, assignee
  and labels are chosen in VS Code pickers run in the extension host; the summary and description come from the page
  as text, with the text the editor started from. A message names no key: every write goes to the panel's own item.
  Each edit is one field (labels as `addLabels`/`removeLabels`, which core resolves against the item as it reloads
  it). Before writing, `AgentVaultHost.fresh()` re-reads the item from disk (`refresh()`), and the edit stops or asks if the
  field changed since the edit began: a stale status picker writes nothing and opens again from the new status;
  priority and assignee ask; summary and description ask Keep Draft or Overwrite, comparing text as core stores it (LF,
  trimmed). Once a question is agreed to, the item is read again, and a field that differs from the one asked about is
  asked about again, for as long as it does (SA-591). What another program writes between that last read and the write
  is not seen, and is replaced. In each of these questions the first button, which VS Code gives the keyboard, is the one that writes
  nothing: the user can still be typing when it comes up (SA-639). The pickers open from the item in memory, so at once, and may show a value the disk no longer has; that
  is why the re-read comes after the choice, and why it also covers a choice marked as current. Labels need no
  question, but the item is re-read for them too, and again once a question about a changed field or another vault is
  agreed to, so an item that is gone or can't be read is refused at once, not after a wait for the write lock. Up to
  v0.14.0 that re-read was also the only guard when neither the folder nor the item's file could be read, since core then
  wrote from the copy it had. Now core refuses too.
  The status picker offers `TRANSITIONS[status]` only, and core checks the move again when it writes.
  Core's zod issue lists are shown as "field: message" (`coreErrorText`). An edit belongs to the vault open when it
  began: `checkVault()` refuses it after the re-read, and again right before the write, if the host's root differs,
  since another vault can have an item with the same key. v0.15.0 does not replace that check. Core keeps a write in the
  vault open when it is *called*, but an edit that began in one vault can ask for its write after the next one has opened,
  and core can't know which vault the user was looking at. `EMBED.md` asks hosts for this same check, with nothing
  awaited between it and the write.
- **Where an edit's time goes (SA-514, SA-526).** From the choice to the write done, an edit (or a comment) looks through
  the whole vault twice, once in `fresh()` and once in `VaultService` before it writes. One that asked about a changed
  field or another vault looks once more after the answer. The watcher then does it once more. Since v0.14.0 a look
  lists the folders and stats every file, but reads only those that changed; core also reads again a file changed in the
  last 3 s, and every file of a vault on a network path. Before, each look read every file, the watcher looked twice,
  and `fresh()` asked for git's status too.
  Medians from `node scripts/measure-vault-edit.mjs`, in ms, on a machine other agents were using:

  | | v0.13.1, 620 items | v0.14.0, 620 items | v0.13.1, 2,000 items | v0.14.0, 2,000 items |
  | --- | --- | --- | --- | --- |
  | Processors busy | 61% | 47% | 88% | 48% |
  | `fresh()` | 1,373 | 12 | 4,903 | 46 |
  | The write | 1,319 | 151 | 5,067 | 252 |
  | From the choice to the write done | 2,701 | 164 | 10,781 | 296 |
  | Then, until the watcher's update | 2,525 | 313 | 9,231 | 550 |

  Most of what is left is `git add` and `git commit`. `test/vaultItemPanel.test.js` holds an edit to the number of looks and
  to reading its own item's file alone. Run the script, after `npm run compile`, before and after pinning a release: it
  times an edit on a synthetic vault it makes itself.
- **An item's history (SA-520, `src/vaultHistory.ts`)** comes from `VaultService.getHistory({ key, limit })`, read only
  while the panel's History section is open. Since v0.14.0 core gives the item's own changes alone, follows it through a
  changed key, the trash and restores, pages by the item's changes, and says what changed in a vault inside a larger
  repository too. `src/vaultHistory.ts` still has what it needed before that: it always starts at the newest change and
  asks for a larger `limit` (100 at most, core's cap), never an `offset`, and it cuts the list where the `id` changes.
  Dropping those is SA-575. Since v0.16.0 (TV-114) `getHistory` rejects when git fails, and the section shows core's
  reason as a failure; before, that was an empty page too. An empty page is still followed by a `git log -1` of the
  item's file to tell no history from no changes, rather than by core's `noHistory`. v0.16.0 (TV-97) also names the first
  entries of a list and the last ones removed, a line each, so the lists come after every other field and
  "Description edited", where the limit of 12 lines can't hide those. The watcher can report another process's
  write before that write is committed; the panel then reads again, up to three times. `node
  scripts/measure-vault-history.mjs 9000`, after `npm run compile`, took 0.3 to 0.7 s for an item in a vault of 9,000 commits.
- **What the re-read does not close.** There is no compare-and-set between SessionsAI's re-read and its write: a
  write to the same field from another process landing between them still wins or loses by order. Since v0.12.0
  (TV-79, the write lock) a write no longer reverts another process's write to a different field, as long as both
  writers run 0.12.0 or later; an older server or embed still can. The guide tells users to check an item an agent
  is busy with after editing it.
- **The views call rules.cjs in the extension host.** `rules.cjs` is CommonJS and the webview pages load no bundle,
  so the Agent Vault view (`src/vaultView.ts`, `src/vaultItems.ts`) groups and orders the rows with
  `AgentVaultHost.rules()` (`boardColumns`, `isClosed`) and posts them ready to draw. Its ready set comes from
  `AgentVaultHost.ready()` alone, so core's `VaultService.prime` (in the bundle since v0.11.0) can replace that one
  method.
- **The item search orders its own rows (SA-519).** Open Agent Vault Item… (`src/vaultItemPicker.ts`, matching and
  order in `src/vaultItemSearch.ts`) is a quick pick with every row `alwaysShow`. VS Code's own filter needs the typed
  text in one piece, and as soon as something is typed it sorts the rows whose *label* matches by label text: with the
  key and summary as the label, `sa-1` put SA-10 first. So the label is the key alone, and the picker sets
  `sortByLabel = false`, which is not in the public API (the proposal `quickPickSortByLabel`) but works in VS Code
  1.123.0 and 1.151.1 without declaring it. It is set inside a `try`. Without it a full key still comes first, and only
  part of a key mixes open and closed items; the e2e scenario `vault-search-key` fails then. The rows come from
  `AgentVaultHost.items()` and `projects()`, read once when the box opens and again on each change, never per key press:
  at 2,000 items, listing them took about half a second on a busy machine.
- **A quick pick reports a choice by its place in the list**, looked up in the rows the extension has set by then. So
  when the list changes by itself, for a moment a choice counts only if it can mean one item alone, or is the item whose
  full key is typed. Otherwise the box stays open and nothing opens. The moment lasts until 300 ms after VS Code has
  drawn the new rows, not after they were set: with the extension host or the window stuck in between, an Enter on the
  old rows comes in later than any fixed time. What says they are drawn is `onDidChangeActive`. VS Code 1.123.0 and
  1.151.1 send it after every change: the first row, then the row the extension made active, if that is another one or
  none. The row is looked up in the rows set by then, so if there are fewer of them it can come in as none. Without a
  report that fits, the moment ends 5 s after the last change. So it can end too early only if either is stuck for longer than that, or
  if the user, still on the old rows, moves to the very places it waits for.
- **The item panel opens links through rules.cjs.** `src/vaultOpen.ts` sends a URL to `classifyOpen` alone, so the
  schemes allowed are core's `ALLOWED_EXTERNAL_SCHEMES`. A `file` or `folder` path first meets SessionsAI's own guard
  (a `:` anywhere but a leading drive letter, a relative path, or a network path is refused), then `classifyOpen`. The
  guard runs first so NTFS stream names stay refused whatever the pinned release says about them (v0.10.0 let them
  through; TV-71 fixed it in v0.11.0). Whether a comment is a HANDOFF (the item panel's pin, the transcript's vault
  chip) is rules.cjs `isHandoff` (exported since v0.12.0), through `AgentVaultHost.rules()`; `VaultRules` types it
  from `rules.d.cts`, so a release without it fails to compile.
- **Synced folders.** The host calls `useSyncedRoots` with the `OneDrive`, `OneDriveCommercial` and
  `OneDriveConsumer` environment variables, so a later attach can link a OneDrive file rather than copy it.
