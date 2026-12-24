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
"todoVault": { "release": "v0.13.1" }
```

A test checks that the committed folder is that release: the manifest's `version` matches the tag, every file's size
and SHA-256 match the manifest, and no file the manifest does not list is in the folder.

## Moving to a new vault release

1. Change `todoVault.release` in `package.json` to the new tag, for example `v0.14.0`.
2. Run `node scripts/sync-vault.mjs`. No token is needed: both repos are public.
3. Run `npm test`, and `npx vsce ls` to see what the `.vsix` would contain.
4. Commit `package.json` and `vendor/vault/` together.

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
  save re-reading its item as the window closes is still written. A host.cjs without `close` or `getDependencies` fails to
  compile here, and at run time leaves the host in state `failed`, naming what is missing.
- **Dependencies** come from `VaultService.getDependencies` (v0.13.0), the function behind `vault_get_item`'s
  `dependencies` and `dependents`. Its rows have no item type, so `AgentVaultHost` looks each key's item up.
- **Every item, not the first 500.** Since v0.13.1 `VaultService.snapshot()` holds every item, so
  `AgentVaultHost.snapshot()`, `fresh()` and `onChanged` hand on core's list as it is. `listItems` still returns 500 at
  most per call, so `ready()` pages through it, with nothing awaited between two pages, so no write or reload can move an
  item from one page to another. `test/vaultOver500.test.js` fails if a pinned release stops the snapshot at 500 again.
- **The snapshot never goes to a webview.** It grows with the vault, descriptions and comments included. The Agent
  Vault view gets a row per item without them (`buildVaultView`), and an item panel gets its own item
  (`buildItemModel`). `scripts/measure-vault-view.mjs` times a refresh of the view on a synthetic vault and prints the
  size of the snapshot and of the view's message; nearly all of the time is core reading the files.
- **Writes** go through `VaultService`, which queues them and reloads before writing, so fields SessionsAI does not
  know are kept.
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
  it). Before writing, `AgentVaultHost.fresh()` re-reads the vault (`snapshot()`), and the edit stops or asks if the
  field changed since the edit began: a stale status picker writes nothing and opens again from the new status;
  priority and assignee ask; summary and description ask Overwrite or Cancel, comparing text as core stores it (LF,
  trimmed). The pickers open from the item in memory, so at once, and may show a value the disk no longer has; that
  is why the re-read comes after the choice, and why it also covers a choice marked as current. Labels need no
  question. The status picker offers `TRANSITIONS[status]` only, and core checks the move again when it writes.
  Core's zod issue lists are shown as "field: message" (`coreErrorText`). An edit belongs to the vault open when it
  began: `checkVault()` refuses it after the re-read, and again right before the write, if the host's root differs,
  since another vault can have an item with the same key.
- **Where an edit's time goes (SA-514).** Almost all of it is reading every file in the vault. From the choice to the
  write done, an edit (or a comment) reads the whole vault twice, once in `fresh()` and once in `VaultService` before
  it writes; a change of labels reads it once. The watcher then reads it twice more, and the next edit waits behind
  those. At 620 items with history on, an edit took about 2 s: 0.8 s for each read, 0.15 s for `git add` and `git
  commit`, 0.13 s for `fresh()`'s git status, 0.03 s for the item's file and a few milliseconds for the lock with
  nobody else holding it. These times are from a busy machine (processors at 64%, other agents' tests running) and
  were over twice as long at 94%; a quiet machine was never measured. The counts of reads do not depend on the
  machine, and `test/vaultItemPanel.test.js` holds an edit to them. The reads are core's, so making them cheaper takes
  a todo-vault release that reads only changed files (TV-105, then SA-526). `node scripts/measure-vault-edit.mjs`,
  after `npm run compile`, times an edit on a synthetic vault it makes itself: run it before and after pinning one.
- **An item's history (SA-520, `src/vaultHistory.ts`)** comes from `VaultService.getHistory({ key, limit })`, read only
  while the panel's History section is open. It always starts at the newest change and asks for a larger `limit` (100 at
  most, core's cap), never an `offset`: core passes it to `git log --follow` as `--skip`, which then counts every commit
  in the vault, so a second page repeats most of the first. Core also gives an empty page when git fails, so an empty
  one is followed by a `git log -1` of the item's file to tell no history, no changes and a failed read apart.
  `--follow` follows copies too, so an item made with much the same text as another runs on into that one's commits; the
  list ends where the `id` changes, which a changed key does not do. In a vault that is a folder inside a larger
  repository, core does not know the item's file by its path from the repository's root and gives no fields: the section
  then lists only the times, and says why. The
  watcher can report another process's write before that write is committed; the panel then reads again, up to three
  times. `node scripts/measure-vault-history.mjs 9000`, after `npm run compile`, took 0.7 s for an item with few
  changes in a vault of 9,000 commits, and 0.1 s for one with many.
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
