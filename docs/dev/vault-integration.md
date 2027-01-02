# Bringing the agent vault into SessionsAI

Investigation for SA-420 (epic SA-419): can the vault (the task store the agents work from, and the desktop app over
it) live inside VS Code beside SessionsAI, as one extension, as a companion extension, or some other way, so that the
agent workflow is packaged with SessionsAI? This note describes the vault from its code, compares the options, and
records the decision, a build order and the questions that were put to the user.

**Status.** The first version of this note (PR #431) recommended option 2, a companion extension. Two spikes then ran
([`vault-mcp-spike.md`](vault-mcp-spike.md) and [`vault-webview-spike.md`](vault-webview-spike.md)), the TV
orchestrator reviewed the note and both spikes, and the user decided on 2026-12-09: **option 1, one extension, with a
copied build** (section 6). The option 2 analysis stays in section 4 as the alternative that was considered. Where the
code lives (4.1) and the build order (section 6) follow the decision. The UI route was then decided the same day, after
SA-428 ([`vault-ui-native.md`](vault-ui-native.md)): **route 2, native SessionsAI views**, built in waves, with a list
and not a board, and Jira in VS Code left for later (sections 6 and 8). On 2026-12-22 the user added a full list and a card
view in an editor tab (the decision at the top of [`vault-ui-native.md`](vault-ui-native.md)).

**Read against:** the todo-vault repo at commit `8ee3d14` (version 0.9.0), SessionsAI 0.6.100, Claude Code 2.1.340,
Node 24.18, Windows 11, on 2026-12-09. The todo-vault repo was only read. Its sources were bundled with esbuild into
a temp folder outside both repos for the size and start-up checks in section 3. Nothing was built, installed or
changed in that repo. Paths below are relative to the todo-vault repo unless they start with `src/` (SessionsAI).

## 1. Summary

- **Every option is feasible.** The vault's core library bundles into a CommonJS file the way SessionsAI builds
  (`esbuild --platform=node --format=cjs`) with no change. The MCP server bundles too, and answered `initialize`,
  `tools/list` (36 tools) and `vault_ready` over stdio from the bundle, after one shim for how it reads its own version
  (section 3.2). The React UI bundles with esbuild for a browser target with no change, and the webview spike ran it
  in a VS Code panel (section 3.3). Its only link to Electron is one object, `window.vault` (63 methods), which a
  webview message bridge stands in for.
- **The MCP spike answered the open question.** A session started with `--mcp-config` naming `agent-vault` gets the
  bundled server in place of the user's entry, silently, in any config scope, and nothing from the user's entry (such
  as `VAULT_GIT=1`) carries over. VS Code's own executable runs the server with `ELECTRON_RUN_AS_NODE=1`. Registering
  a server for VS Code's chat with `vscode.lm.registerMcpServerDefinitionProvider` (1.101 or later) reaches VS Code's
  own chat, not Claude Code (section 4.6).
- **Decision (user, in chat, 2026-12-09): option 1, one extension, copied build.** SessionsAI ships the vault core,
  the MCP server and the vault UI in its own `.vsix`. The todo-vault repo builds and smoke-tests an "embed" target and
  attaches it to a tag or release, and a SessionsAI sync script pulls a pinned tag into one generated folder. The TV
  orchestrator's reasons are in section 6. The desktop app stays, for the personal vault and as a fallback.
- **UI route (user, in chat, 2026-12-09): route 2, native SessionsAI views, built in waves.** The embed target ships no
  renderer. A status-grouped list with a picker offering only legal moves is enough, with no board for now.
  Descriptions are edited as markdown text in the first wave, with rich text a later item. Jira in VS Code is not
  needed yet. The reasoning is in [`vault-ui-native.md`](vault-ui-native.md).

## 2. What the vault is today

### 2.1 Packages

The todo-vault repo is an npm workspace (`packages/*`, `apps/*`), MIT licensed, public on GitHub, Node 22 or later
for its tests.

| Package | What it is | Runtime dependencies |
|---|---|---|
| `packages/core` (`todo-vault`, ESM) | The vault library (`vault.ts`, 3,750 lines), its schema, the Jira push, git history, the CLI (`vault`, `cli.ts`) and the MCP server (`mcp-server.ts`). About 13,000 lines of TypeScript. Not published to npm: the name `todo-vault` is free there. | `@modelcontextprotocol/sdk`, `yaml`, `zod` |
| `apps/desktop` (`@todo-vault/desktop`, private) | The Electron app (`electron-vite`): `src/main` (about 2,700 lines), `src/preload` (100), `src/shared` (1,100), `src/renderer` (React, about 12,900 lines). Not packaged into an installer yet: it runs from a clone, through a desktop shortcut that starts `out/` (`PACKAGING.md`). | `chokidar`, `@anthropic-ai/sdk`, React, tiptap, dnd-kit (the last three bundled into the renderer) |

### 2.2 On disk

A vault is a folder: `items/<KEY>.md` (YAML frontmatter with every field, comments and links included, then the
description as markdown), `projects/<KEY>.md`, `scratch/` (the scratch pad), `attachments/`, `.trash/`,
`.counters.json` (the highest key handed out per project, so a deleted key is never reused), and usually a `.git`
folder. The agent vault also holds `PROTOCOL.md`. One app and one MCP server serve every vault: the agent vault and
the user's personal vault are two folders, chosen by `VAULT_DIR` for the server and by the folder picker for the app.

### 2.3 The desktop app's three parts

- **Main process** (`src/main/index.ts`). Owns the one `VaultService` (`vault-service.ts`), which holds the open
  `Vault`, the file watcher, and a promise queue that serializes every write, reload and snapshot in this process.
  Every write reloads the vault from disk first, so an edit another process made a moment ago is not written over.
  Main also owns everything that needs Node or the OS: native dialogs, `shell.openPath` and `openExternal` (with a
  scheme allowlist and a refusal list for executable file types), Jira credentials and the Anthropic API key in
  Electron's `safeStorage` (`secrets.ts`), the Jira client and push (`jira-*.ts`), the optional "draft an item from a
  sentence" call to the Anthropic API (`claude.ts`), theme (`nativeTheme`), zoom, the remembered vault folder in
  `userData/settings.json`, and a single-instance lock.
- **Preload** (`src/preload/index.ts`). A sandboxed CommonJS script that exposes one object, `window.vault` (the 63
  members of `VaultApi`), through
  `contextBridge`. Each method is an `ipcRenderer.invoke` on a named channel, plus two event subscriptions. The one
  thing it does itself is `webUtils.getPathForFile`, to learn the real path of a file dropped on the window.
- **Renderer** (`src/renderer`). React, with no Node (`contextIsolation`, `sandbox`, `nodeIntegration: false`) and a
  strict CSP. Views: board, backlog table, agenda, calendar, item detail with a tiptap editor, history, scratch pad,
  trash, Jira settings, mapping and push, command palette. It works from one snapshot of the whole vault (projects,
  every item (up to 500 before v0.13.1), scratch notes, git status, trash count), and every write answers with a
  fresh snapshot that replaces it.

### 2.4 What the renderer needs from main

The surface is the `VaultApi` interface in `src/shared/api.ts` (63 members; the first version of this note said 64).
Every call returns `{ ok, value }` or
`{ ok: false, message }`, never a rejection, because Electron's structured clone drops `Error` classes.

| Group | Methods |
|---|---|
| Vault | `getSnapshot`, `chooseVault` (native folder picker, offers to create a vault), `openVault`, `initVault`, `reload`, `getSuggestedVault`, `turnOnHistory` |
| Reads | `listItems`, `getAgenda`, `getRelated`, `getHistory` (`git log`), `listTrash`, `listScratch`, `listTrashedScratch` |
| Item writes | `createItem`, `updateItem`, `updateItems`, `transitionItem`, `tickItem`, `moveItem`, `addComment`, `addLink`, `removeLink`, `relabelLink`, `attachViaDialog`, `attachPaths`, `deleteItem`, `restoreItem` |
| Scratch writes | `addScratch`, `updateScratch`, `removeScratch`, `restoreScratch`, `promoteScratch` |
| Projects | `createProject`, `updateProject`, `moveProject`, `hideProject`, `unhideProject` |
| OS | `revealPath`, `openTarget`, `pathsForFiles` (preload only), `getTheme`, `setTheme`, `getVersion` |
| Claude key | `claudeStatus`, `setClaudeKey`, `clearClaudeKey`, `draftItem` |
| Jira | `jiraStatus`, `setJiraCredentials`, `testJiraConnection`, `clearJiraCredentials`, `jiraLoadMap`, `jiraLoadMeta`, `jiraSaveMap`, `jiraSearchPeople`, `jiraSearchUsers`, `jiraPreviewPush`, `jiraPush`, `jiraMarkInSync`, `jiraResolveUncertain` |
| Events | `onChanged` (a new snapshot after a file change), `onJiraPushProgress` |

Nearly all of it is the core called through `VaultService`, and would move to a VS Code extension host unchanged.
The Electron-specific part is small and has a VS Code counterpart for each piece:

| Electron | VS Code |
|---|---|
| `ipcMain.handle` / `ipcRenderer.invoke` | `webview.postMessage` and `onDidReceiveMessage`, with a request id per call |
| `dialog.showOpenDialog`, `showMessageBox` | `window.showOpenDialog`, `window.showInformationMessage` with items |
| `shell.openExternal`, `openPath`, `showItemInFolder` | `env.openExternal`, the `vscode.open` and `revealFileInOS` commands |
| `safeStorage` files | `ExtensionContext.secrets` (`SecretStorage`) |
| `userData/settings.json` | `ExtensionContext.globalState`, or a setting for the vault folder |
| `nativeTheme`, zoom | VS Code's theme (CSS variables and body classes in the webview) and its own zoom: both dropped from the bridge |
| `webUtils.getPathForFile` | No equivalent in a webview. A drop from the OS (with Shift held) gives the file's bytes and no path, and a drag from VS Code's Explorer never reaches the page ([webview spike](vault-webview-spike.md) 3.5) |
| Single-instance lock | None: each VS Code window has its own extension host (section 2.7) |

### 2.5 How agents reach the vault

`packages/core/src/mcp-server.ts` is a stdio MCP server (`McpServer` from `@modelcontextprotocol/sdk`). It opens the
vault named by `VAULT_DIR` (or its first argument, or `./vault`), commits each write when `VAULT_GIT=1`, and
registers 36 `vault_*` tools (37 since v0.14.0, with `vault_get_protocol`) and an item resource. Its `instructions` block
is built at start-up because it reports whether git is on and, since v0.14.0, names the vault's `PROTOCOL.md` if it has one. Stdio is deliberate: a comment there warns that an HTTP transport would bring the SDK's `hono`
dependencies into the running code.

It is started by each client, once per session. On this machine the user's Claude Code config (`~/.claude.json`)
has an `agent-vault` entry, at user level and again for the SessionsAI folder, with `command: node`, the absolute path
of `packages/core/dist/mcp-server.js` in the clone, and `VAULT_DIR` and `VAULT_GIT=1` in `env`. The personal vault
is reached under another server name, `todo-vault` (`PROTOCOL.md`); that entry was not read for this note. So ten
Claude sessions mean ten server processes over one vault,
each with its own in-memory index. A change to the server reaches a session only after the clone is pulled,
`packages/core` rebuilt and the session restarted (`scripts/vault-server-status.mts`, run from a SessionStart hook,
says when that is due).

### 2.6 File watching

The app watches `items/`, `projects/` and `scratch/` with chokidar 4 (pure JavaScript, no native module), ignores the
`.tmp-` files the core's atomic writes leave for a moment, waits for writes to settle, and reloads 150 ms after the
last event. Its own writes fire the watcher too, which is why reloads join the write queue. The MCP server does not
watch: it reloads before each tool call.

### 2.7 Git commits and several writers

When git is on, each write ends with `git add -A` and `git commit --no-verify`, run with `execFile` (no shell). A
commit is best effort: a failure is recorded for the history banner and never fails the write. When this was
written nothing serialized writers across processes; the write lock of v0.12.0 does. What keeps several of them safe is
in the core:

- every writer reloads from disk before it writes, so the rule is last write wins over fresh state. Since v0.12.0 it does
  so under a write lock all processes share, and since v0.15.0 it refuses to write an item whose file it can't read then;
- a new item claims its key by creating its file exclusively (`createFileExclusive`: a hard link, or `wx` where
  hard links are missing), and a lost race takes the next key;
- `.counters.json` only ever moves up, with a jittered retry.

Two processes committing at once can still meet on git's `index.lock`; the loser's commit is skipped, and the next
commit picks its change up. The comment on the desktop app's single-instance lock (`src/main/index.ts`) still says two
creates can be handed the same key. It was written before the exclusive create and is out of date on that point,
though the `index.lock` part still holds.

A VS Code host would be one more writer of this kind. Each VS Code window runs its own extension host, so two
windows would be two writers (and two watchers), which is the same class of risk as two MCP servers today.

### 2.8 Windows-specific

- `synced-roots.ts` finds OneDrive folders from the environment and `reg query` of
  `HKCU\Software\Microsoft\OneDrive\Accounts`, so a copy out of a synced folder can be refused or turned into a link.
- Renames are retried on `EPERM`, `EACCES` and `EBUSY` (antivirus and search indexers hold files for a moment), and
  the counter write retries longer because concurrent renames onto one file fail with `EPERM`.
- `git log` runs with `windowsHide`.
- The tests glob in their npm scripts, which needs Node 22 because `cmd.exe` does not expand globs.
- The launcher is `scripts/launch.vbs` behind a `.lnk` that `npm run shortcut` writes, and `scripts/bootstrap.ps1`
  sets up a clone.

### 2.9 The workflow around the vault

The agent workflow is more than the vault. Today it is made of:

- `PROTOCOL.md` in the agent vault folder, printed into each session by a SessionStart hook;
- role files (`orchestrator`, `ext-worker`, `reviewer`, `release-manager` for SA; `orchestrator`, `core-worker`,
  `desktop-worker`, `reviewer`, `friction-triager` for TV) in each repo's `.claude/agents/`, gitignored, and written
  for that repo (they name its paths, branches and test commands);
- skills in `.claude/skills/` (`ship-change`, `start-change`, `git-recover` here), also gitignored and repo-specific;
- hooks in `.claude/settings.local.json` with absolute paths (`PROTOCOL.md`, `scripts/usage-now.mjs`,
  `vault-server-status.mts`);
- the `agent-vault` entry in the user's MCP config.

None of this ships with anything today. SA-316 exists because changes on the TV side leave these SA files behind.

## 3. Feasibility checks

All output went to a temp folder outside both repos and was deleted afterwards. The bundler was SessionsAI's own
esbuild 0.28.

### 3.1 The core library in a CommonJS bundle

`esbuild packages/core/src/index.ts --bundle --platform=node --format=cjs --target=node20` built with no warnings:
609 KB (135 KB gzipped), 294 KB minified. By input: `yaml` 253 KB, the vault's own code 230 KB, `zod` 118 KB. A script
`require`d the bundle, made a vault in the temp folder with `Vault.init`, created a project and an item, and listed
it. The desktop app already bundles the core into its CommonJS main process the same way (`electron.vite.config.ts`).

### 3.2 The MCP server as a bundled file

Bundled the same way, the server is 1.25 MB (262 KB gzipped), or 603 KB minified (180 KB gzipped). By input: `zod`
253 KB, `yaml` 253 KB, the vault 265 KB, `ajv` 207 KB, the MCP SDK 154 KB. It contains its own copy of the core.

As bundled, it exits at once: `version.ts` reads `../package.json` through `createRequire(import.meta.url)`, and
`import.meta.url` is undefined in a CommonJS bundle (esbuild warns). With `--define:import.meta.url=__url` and a banner
setting `__url` from `__filename`, plus a `package.json` one folder above the bundle, it started, and over stdio
answered `initialize` (server `todo-vault-mcp-server`), `tools/list` (36 tools) and a `vault_ready` call on the temp
vault. A shipped build should not need that shim: the version should be injected at build time (TV-40, plan-first).
The core's own build is plain `tsc`, so "injected" means one of two things, and TV-40 picks: a generated module
(`src/version.generated.ts`) written before `tsc`, or leaving `version.ts` alone and having the embed build's esbuild
replace that one module (`--define` or an `onResolve` plugin), which needs no change to the core. The first bundles
cleanly from any bundler, and is the one TV preferred. `version.ts` is deliberately not exported from `index.ts`, which
is why only the CLI and the MCP server meet the shim and the core library does not.

### 3.3 The React UI with esbuild

`esbuild src/renderer/src/main.tsx --bundle --format=iife --jsx=automatic --minify` built with no errors: 897 KB of
JavaScript and 38 KB of CSS (278 KB and 7.5 KB gzipped). The current Vite build is 2.07 MB of JavaScript (420 KB
gzipped). So the UI needs no Node and no Vite. The webview spike then ran it: with `window.vault` replaced by a
`postMessage` proxy it rendered the board, backlog, item detail and scratch pad in a VS Code panel and every write
tried reached the vault on disk ([`vault-webview-spike.md`](vault-webview-spike.md)). That bundle used
`--tsconfig=apps/desktop/tsconfig.web.json` to resolve the `@shared` alias, so it built the renderer from its place in
`apps/desktop` without extracting it into a shared package (section 6, TV item 3). The host side was the desktop's
own `VaultService`, bundled unchanged (it has no Electron import).

### 3.4 VS Code APIs and the versions they need

When this was checked, SessionsAI's `engines.vscode` was `^1.90.0`; it is now `^1.123.0` (SA-441). The installed
`@types/vscode` is 1.140.0. Checked against the published
`@types/vscode` 1.100.0 and 1.101.0:

| API | First in | Note |
|---|---|---|
| `lm.registerMcpServerDefinitionProvider`, `McpStdioServerDefinition`, `McpHttpServerDefinition`, `contributes.mcpServerDefinitionProviders` | 1.101 (absent from 1.100) | The provider must be declared in `contributes` with the same id. Servers are for "the language model" of VS Code's chat. `McpStdioServerDefinition`'s docs say a Node server "may use `process.execPath` to use the editor's version of Node.js". |
| `window.registerWebviewViewProvider`, `window.createWebviewPanel` | before 1.90 | SessionsAI already uses both. |
| `ExtensionContext.secrets` (`SecretStorage`) | before 1.90 | Present in 1.100. |
| `Extension.exports`, `extensions.getExtension` | before 1.90 | How a companion hands SessionsAI an API. |
| `extensionDependencies`, `extensionPack` | manifest fields | Not API: in `package.json`. Behaviour as the extension manifest reference describes it, not tried here. |

With the floor at 1.123, `registerMcpServerDefinitionProvider` (1.101) is always present: registering an MCP server
needs no guard and no further `engines.vscode` raise.

## 4. The options

### 4.1 Option 1: one extension (the decision)

The vault core is bundled into SessionsAI. The vault UI is native SessionsAI views (route 2, decided 2026-12-09,
[`vault-ui-native.md`](vault-ui-native.md)) that call a `VaultService` in the extension host directly, with no
message bridge and no renderer. The MCP server ships in the `.vsix` as its own file. The user chose this option on
2026-12-09, with a copied build (below). The first version of this section assumed the React renderer behind a
`window.vault` shim (route 1); the webview spike proved that works, and it was not chosen.

- **Reuses:** the core as-is; `VaultService` with Electron removed (the spike bundled it unchanged: it has no
  Electron import); the `VaultApi` types; the MCP server, once its version is injected; SessionsAI's own page
  conventions, codicons, tooltip module and e2e harness.
- **Rewrites:** the views, in SA, in SessionsAI's style (a side bar view and an item panel); the host side as
  direct calls into `VaultService`; secrets onto `SecretStorage` when Jira comes back; and the logic the desktop keeps
  in its main process or renderer (rank order, form rules, the link scheme allowlist) moved into the core or host
  package by TV, so both UIs call one copy (the logic move: TV-55 in core, TV-56 for the desktop).
- **Where the code lives: a copied build.** SessionsAI needs the vault's built code at build time and in CI, from a
  clean checkout, and the todo-vault packages are not on npm.
  - **TV builds an "embed" target** and attaches it to a tag or release: `mcp-server.cjs`, the core and host
    `VaultService` as `.cjs`, a notices file and `embed-manifest.json`. No renderer: route 2 does not need one. TV CI
    builds it and smoke-tests it (the server answers `initialize`, `tools/list` and `vault_ready` on a throwaway vault;
    the host module loads).
  - **SessionsAI syncs a pinned tag** with a script like `scripts/sync-prices.mjs`, into one folder marked
    `linguist-generated` in `.gitattributes`, so a diff of the copy is collapsed in review and nobody edits it by hand.
    The pin is the tag, so a vault change reaches SessionsAI only when someone bumps it.
  - **What it costs TV:** TV-40 (bundle the server and CLI without the version shim); moving `VaultService` out of
    `apps/desktop/src/main` into a host-neutral module both the desktop and the embed build import; a CI job for the
    embed target; treating `VaultApi`, the host service's interface and the MCP server's arguments and environment as
    a contract changed only through a plan-first item, since SessionsAI now consumes them; and tagging when SessionsAI
    should take a change.
  - **Considered and not chosen**, with the TV orchestrator's view:
    - *npm* (publish `todo-vault` and a UI package): public semver promises and UI packaging work, for one consumer.
    - *A pinned-commit fetch* (SessionsAI fetches TV's sources at a commit): the **fallback** if attaching the embed
      build to a tag or release proves awkward.
    - *A git submodule:* it works badly with agent worktrees. Each worktree needs `submodule update`, and the pin hides
      inside a gitlink.
    - *Merging the repos:* it puts both into one workspace, and merges CI, releases, role files and vault projects (SA
      and TV) for no gain over the copied build. Not now.
- **Size:** about +300 KB to the `.vsix` on route 2 (minified MCP server 180 KB and core in the extension host 135 KB,
  gzipped; the renderer's 285 KB is not shipped), so from 621 KB (0.6.100) to about 0.9 MB. Loading the core lazily
  from its own `dist/` file on first use would keep the 1.5 MB `dist/extension.js` from growing for users who never
  open a vault.
- **Effort, after the decision:** about 8 to 11 PRs for the UI and the TV logic move
  ([`vault-ui-native.md`](vault-ui-native.md) sections 1 and 3.2), plus the work that does not depend on the UI.
  - *Not UI, TV:* filed under epic TV-48: TV-40 (version), TV-49 (`VaultService` into `packages/host`), TV-50 (the
    desktop switches to it; two PRs because core lands before desktop), TV-51 (the embed target) and TV-52 (the CI job,
    smoke test and tag attachment).
  - *Not UI, SA, filed under SA-419:* SA-429 (the sync script and generated folder), SA-430 (Claude sessions get the
    bundled server) and SA-431 (the same for Copilot CLI).
  - *UI, route 2:* SA-433 to SA-438 (section 6, steps 7 and 8). TV's share is 1 to 2 PRs, the logic move (rank order,
    form rules, and the link allowlist: `ALLOWED_EXTERNAL_SCHEMES` and `openTarget`'s refused file types, which live
    in the desktop's main process), plus 1 later for the rich editor's mapping. Filed as TV-55 and TV-56. TV-44 and TV-45 are not
    needed by SA; the TV orchestrator's view is to keep them as desktop hardening. The route 1 figures (a renderer
    bundle, 10 to 15 PRs) are in `vault-ui-native.md` for comparison.
  - *Jira, not needed yet.* The agent vault is not pushed to Jira today, so the push is left for later. The TV half
    is filed anyway as TV-53 and TV-54 (the Jira push host code into `packages/host`); SA does not need them until Jira
    comes back. When it does, the SA half is about 3 to 4 PRs (`vault-ui-native.md` section 5.8): credentials on
    `SecretStorage`, a push preview and the push, mark in sync and the uncertain matches.
    Background: the push code lives in the desktop app, not the core. The core has the client and mapping helpers,
    but the push orchestration is `apps/desktop/src/main/jira-push.ts` (about 537 lines, importing `app` from
    `electron`), with `jira-mapping.ts`, `jira-credential.ts` and `jira-names.ts` beside it and `secrets.ts` on
    `safeStorage`, about 1,000 lines in all.

### 4.2 Option 2: a companion extension (considered, not chosen)

The first version of this note recommended this option. It is kept as the alternative. A second extension,
"Vault for SessionsAI" or similar, with its own `.vsix`. It is built in the todo-vault repo as a
new workspace, `apps/vscode`, beside `apps/desktop`. Inside, it is option 1's vault half: core, `VaultService` port,
webview UI, MCP server.

- **Which repo:** the todo-vault repo. As a sibling workspace it uses `packages/core` and `apps/desktop/src/renderer`
  directly, with no publishing step and no vendored copy, and TV's workers already know that code. Built in the
  SessionsAI repo, it would hit option 1's "where the code lives" problem.
- **How the two talk:** the companion's `activate` returns an API object, which SessionsAI reads with
  `vscode.extensions.getExtension('<publisher>.<id>')?.activate()`. SessionsAI never requires it: no companion, no
  vault features, and nothing else changes. A small, versioned contract (an `apiVersion` field):
  - `itemsFor({ branch?, assignee? })` and `getItem(key)`: summaries, status, latest `HANDOFF`;
  - `onDidChange`: fired after the companion's watcher reloads;
  - `openItem(key)`: show it in the companion's panel;
  - `mcpServer()`: the command, arguments and env to start the bundled MCP server (section 4.6).
  The other way, SessionsAI exposes commands the companion can run, such as "start a worker on this item"
  (`sessionsai.*` commands with arguments). Plain commands need no API object and survive either side's upgrade.
  Files are the fallback channel: both can read the vault folder, but only the companion should parse it.
- **Packaging together:** the companion lists SessionsAI in `extensionPack`, so installing the companion installs
  SessionsAI with it, and either can still be uninstalled alone. `extensionDependencies` would also install it, but
  makes SessionsAI impossible to disable while the companion is on. SessionsAI's own manifest names neither, so its
  Marketplace users are not handed a task manager.
- **Reuses / rewrites:** as option 1, without the publishing step. New for the todo-vault repo: `.vsix` packaging, a
  Marketplace publish workflow, and an e2e harness for VS Code (SessionsAI's `test/e2e` is the model).
- **Size:** SessionsAI grows only by the integration, a few KB. The companion `.vsix` is about 600 KB to 650 KB.
- **Effort:** about 11 to 15 PRs, most in TV. TV: version injection (1), `apps/vscode` host, bridge and panel (3 to 4),
  MCP registration and `mcpServer()` (1 to 2), exported API (1), packaging and publish workflow (2), e2e (2 to 3). SA:
  the integration (2 to 3, section 5). The TV review put TV's share 2 to 3 PRs higher (a VS Code e2e harness for a
  webview is 3 to 4 PRs if TV's workers are new to it), and softened its `packages/ui` point after the webview spike
  built the renderer in place.

### 4.3 Option 3: keep the desktop app, integrate lightly

The app stays the vault's UI. SessionsAI learns to read the vault and to point at the app.

- **Reuses:** everything in the todo-vault repo as it is.
- **Adds in SA:** a read path to the vault, either the core bundled read-only (135 KB gzipped) or the vault CLI run as
  a child process (`vault show`, `vault list`, `vault ready` exist), which needs the clone; a session's item shown
  beside it; "start a worker on this item".
- **Opening an item in the app:** the app has no URL protocol handler and ignores its command line, and its
  `second-instance` handler only focuses the window. "Open SA-420 in the vault app" needs a TV change: read a key from
  the second launch's arguments (`second-instance` receives them) and select that item (a TV item, not filed, since
only this option needs it).
- **Size:** SA's `.vsix` grows by 0 to 135 KB.
- **Effort:** 4 to 7 PRs: SA 3 to 5, TV 1 to 2.
- **Gap:** this does not package the vault with SessionsAI. The app still runs from a clone, with no installer
  (`PACKAGING.md`), and the MCP server is still configured by hand.

### 4.4 Option 4: a Claude Code plugin for the workflow

Not a UI option: an answer to "how does the workflow ship". Claude Code plugins carry agents, skills and an
`.mcp.json` (seen in the plugins installed on this machine: `.claude-plugin/plugin.json`, `agents/`, `.mcp.json`)
and, by Claude Code's plugin docs, hooks. A `sessionsai-workflow` plugin could carry the MCP server, generic role
agents, the protocol (as a SessionStart hook or the server's `instructions`) and generic versions of `ship-change`
and `start-change`. It would work in any Claude Code session, with or without VS Code. Whether a plugin's stdio
server can point at a file inside the plugin (the docs' `${CLAUDE_PLUGIN_ROOT}`) was not tried. It combines with any
of options 1 to 3, and is the way the workflow could reach someone else's machine.

### 4.5 Option 5: SessionsAI starts the MCP server for its own sessions only

Also not a UI option. Whichever extension ships the bundled server, SessionsAI adds
`--mcp-config '{"mcpServers":{"agent-vault":{…}}}'` to the `claude` processes it starts (Chat here, the terminal
commands), so those sessions get the vault with no entry in the user's config. It is small, and it is the piece of
options 1 and 2 that moves the MCP lifecycle into the extension. Sessions started outside SessionsAI still need the
config entry. The spike confirmed it works under the name `agent-vault` (section 4.6). The entry must be complete
(`VAULT_DIR`, `VAULT_GIT=1`, and `ELECTRON_RUN_AS_NODE=1` with VS Code's executable), must be checked first (`VAULT_DIR`
is a vault), and needs an off switch; the rules are in 4.6. Every `claude` SessionsAI starts, a resumed session
included, needs the flag again (inferred from the flag, not tested with `--resume`).

Built for Claude Code in SA-430 and for Copilot CLI in SA-431, which passes the same config file as
`--additional-mcp-config @<file>`; the Copilot CLI checks are in `docs/dev/copilot-chat.md`, "The agent vault server".

Rejected: serving the desktop renderer to VS Code's Simple Browser from a local HTTP server. It would need an HTTP
API with authentication over the vault, which is what the MCP server's comment warns against, and gives nothing a
webview does not.

### 4.6 The MCP server's lifecycle under each option

Today each Claude session starts its own server from the user's MCP config (section 2.5). That stays true in every
option: stdio servers are per client, and nothing here makes a shared one.

| | Options 1 and 2 | Option 3 |
|---|---|---|
| Who starts it | Claude Code, per session, as now. For sessions SessionsAI starts: from a `--mcp-config` it adds (option 5). For VS Code's chat: VS Code, through the extension's `McpServerDefinitionProvider` (1.101+). | Claude Code, from the user's config, as now. |
| What runs | The server file shipped in the `.vsix`, started with `process.execPath` and `ELECTRON_RUN_AS_NODE=1` in the entry's `env` (it ran the server, also when Claude Code started it); `node` on PATH also works but is not on every machine | The clone's `dist/mcp-server.js` |
| Several sessions at once | One process each, as now (section 2.7) | Same |
| The existing `agent-vault` config entry | Keep it for sessions started outside SessionsAI. Its path points into the clone. The `.vsix` path changes with each version, so it cannot replace that entry, unless the extension copies the server to a fixed path in its global storage on each update. For a session SessionsAI starts, the `--mcp-config` entry named `agent-vault` replaces the user's entry whole, in user, local and project scope, with no warning and no merged env (spike, below). | Unchanged |
| Server version | Moves with the extension's version, so an extension update is a server update at the next session | Moves with the clone, as now |

**What the MCP spike found** ([`vault-mcp-spike.md`](vault-mcp-spike.md), Claude Code 2.1.340):

- Same name: the bundled server replaces the user's, silently, in every scope tried. Another name starts both: 72 tools
  under two prefixes, and two processes. `--strict-mcp-config` would also drop every plugin and claude.ai connector, so
  it is not used.
- Nothing is merged, so the entry carries every variable: `VAULT_DIR`, `VAULT_GIT=1` and, with VS Code's executable,
  `ELECTRON_RUN_AS_NODE=1`.
- An inline JSON argument arrives intact when Chat here starts `claude` without a shell. The terminal commands go
  through the user's shell, so they pass a config file's path. Copilot CLI has the same thing,
  `--additional-mcp-config` (JSON or `@<file>`), later source wins on a name clash, and the `@<file>` form is the one
  to use behind its `.cmd` shim.

**What the TV review of the spike adds (rules for the injected entry):**

- **`VAULT_GIT=1` is mandatory for a vault in a Git repository.** (One in no repository gets `VAULT_GIT=0` since SA-499:
  see 4.11.) Without it nothing is corrupted, but that server's writes land uncommitted, and the
  next writer with git on runs `git add -A` and sweeps them into its own commit. History and undo-by-commit then
  misattribute who wrote what, and reverting that commit reverts the stray writes too. It is a hard rule, not a
  default.
- **Check that `VAULT_DIR` is a vault before injecting, and inject nothing otherwise.** A wrong folder silently splits
  that session onto another vault that no other agent reads. A missing folder makes `Vault.open` throw and the server
  exit, and since the user's entry was replaced, the session then has no `agent-vault` at all.
- **Version skew.** The bundled server moves with the extension and the clone's with `main`, so they often differ, and
  the session uses the bundled one without saying so. An older server silently drops tool arguments it does not know
  (the protocol tells agents to check that `dependsOn` is echoed back), and an unknown enum value written by a newer
  build makes the whole item fail to parse on an older one, so the item disappears from that server's views. The
  `vault-server-status` SessionStart hook reports the clone's `dist/build-info.json`, so it would say "up to date" about
  a server the session is not running. The session's details should name the injected server's version and build, and
  that hook needs to learn about injected servers (a later TV item, not filed). Two server copies are in use (the
  clone's and the `.vsix`'s), so tool-contract changes must reach both quickly.
- **A setting turns the injection off.** The replacement is silent, so a user whose `agent-vault` points at another
  vault or a newer server in their clone needs a way out.
- `ELECTRON_RUN_AS_NODE=1` is inherited by the server's `git` children. That is harmless (git ignores it) and nobody
  should strip it from the env. On Windows a running `Code.exe` cannot be replaced, so a server started from it by a
  long-lived Claude session might hold up a VS Code update (untested).

### 4.7 The personal vault

The app and the server already take any vault folder, so a VS Code UI could open the personal vault as easily as the
agent vault. Options 1 and 2 would want a setting for which folder(s) to open; the MCP server would be registered for
the agent vault only, unless the user wants their personal vault reachable from VS Code's chat too. Under option 3
nothing changes.

**Decided (user, in chat, 2026-12-09):** a VS Code vault UI opens **the agent vault only**, and **the desktop app
stays**, for the personal vault and as a fallback for the agent vault. The MCP server is likewise registered for the
agent vault only. The TV review adds one point: the vault-folder setting should refuse, or at least warn, when the
folder is the personal vault, so the agent-vault-only rule is enforced and not just assumed. Read-only (TV-7): the user
chose "both editable". There is no read-only mode for now, and TV-7 stays on hold, so both UIs write to the agent
vault (more than one writer, section 2.7).

### 4.8 Versioning and release ownership

- **Option 1 (chosen):** the vault UI ships in SessionsAI's releases, so the release-manager ships vault changes, and a
  TV fix reaches users at SessionsAI's next release, once its pinned tag is bumped. TV tags when SessionsAI should take
  a change.
- **Option 2:** TV releases the companion, SA releases SessionsAI, as today. The contract between them is the
  exported API and the `sessionsai.*` commands, versioned by `apiVersion`; each side checks the other's version and
  degrades (no vault chip) rather than failing.
- **Option 3:** nothing changes. The app's argument handling is a TV release.

The todo-vault repo has no Marketplace publishing yet. Option 2 needs one, which could copy SessionsAI's
`publish-marketplace.yml` and its approval step, under the same publisher as SessionsAI.

### 4.9 Licensing

Both repos are MIT, with the same copyright holder, so either can include the other's code. The bundled dependencies
are MIT (`zod`, the MCP SDK, `ajv`, React, tiptap, ProseMirror, dnd-kit, chokidar, the Anthropic SDK), ISC (`yaml`,
`zod-to-json-schema`) or BSD-3-Clause (`fast-uri`). All three ask for their notice to travel with the code, so a
bundled `.vsix` should ship a third-party notices file (esbuild's `--legal-comments` covers part of it).

### 4.10 Marketplace rules

The Marketplace's terms were not reviewed in full for this note, and no rule against bundling an MCP server, a React
UI or a second process came up. What matters in practice:

- no native modules: chokidar 4 is plain JavaScript, git is used from PATH, so one platform-neutral `.vsix` works;
- `git` on PATH is a requirement to state on the listing (writes still work without it, history does not);
- the `.vsix` size stays small (about 0.9 MB in option 1 on route 2);
- **Jira and the Claude key (user, in chat, 2026-12-09):** first "Jira in VS Code, draft-from-a-sentence
  desktop-only", then, after SA-428: **Jira is not needed yet.** The agent vault is not pushed to Jira today, so Jira in
  VS Code is left for later. This reverses the earlier decision for now; TV-53 and TV-54 are filed and SA does not need
  them yet. Draft-from-a-sentence sends text to the Anthropic API with the user's own key, and stays in the desktop
  app, so the VS Code build needs no Anthropic key and its listing makes no such claim. If Jira comes back, its push
  sends item text to the user's own Jira site, which the listing should say, and its credentials go in
  `SecretStorage` (the counterpart of the desktop's `safeStorage`). The effort in 4.1 does not count Jira;
- an `extensionPack` member must itself be on the Marketplace.

### 4.11 The role files and `PROTOCOL.md`

| | Options 1 and 2 | Option 3 |
|---|---|---|
| `PROTOCOL.md` | Stays in the vault folder. Sessions given the server are told to read it (SA-523, below), with no hook. | Unchanged |
| Role files and skills | Stay repo-specific and gitignored for SA and TV. For a new user: a "Set up the agent workflow in this folder" command that writes generic role files from templates, or option 4's plugin. | Unchanged |
| Hooks | Usage check and protocol print move into SessionsAI where they apply to sessions it starts; `vault-server-status` is no longer needed once the server ships in the `.vsix`. | Unchanged |

**How a session hears of `PROTOCOL.md` (SA-523).** Nothing goes on a command line, and nothing widens what a session may
read.

- **Claude Code:** from the server's own `instructions`, which name the file's full path when it exists (v0.14.0). A
  resumed session that has had the server keeps the system prompt it was started with, so it isn't told of a change
  until, by `claude --help`, the conversation is compacted (2.1.354; compaction itself was not tried).
- **Copilot CLI:** it doesn't show the model a server's `instructions`, so SessionsAI points it at `vault_get_protocol`
  through an instructions folder ([`copilot-chat.md`](copilot-chat.md), "The agent vault server"). The path alone is not
  enough: in Chat here a file outside the session's folder is refused with no question, and a session told only the path
  went on to claim an item without the rules.
- **Rejected:** `--append-system-prompt-file` for Claude Code, which a resumed session given the server for the first time
  ignores; the whole text for Copilot CLI, which every session would pay for; and `--add-dir <vault>`, which opens the
  whole vault folder.

**Decided (user, in chat, 2026-12-09): the workflow is for anyone who installs SessionsAI**, not only this machine.
Shipping it means generic templates of today's roles, without SA's and TV's paths, the protocol, and the vault server,
reaching a new user through a setup command or option 4's plugin. Generic role templates and the plugin or setup
command are planned build work (the last step of the build order in section 6), no longer a question.

**Settled by SA-499: a command, not a plugin.** A plugin can't create a vault or set SessionsAI's settings, and it would
be a second copy of the server for one of the two tools. **SessionsAI: Create Agent Vault…** (`src/vaultCreate.ts` and
`src/vaultCreateCommand.ts`) writes the vault through the bundled `VaultService`.

- **The `PROTOCOL.md` text is `templates/agent-vault/PROTOCOL.md`** in this repo. `test/vaultCreate.test.js` starts the bundled
  server and fails when the text names a tool, argument or status it doesn't have, or a HANDOFF shape core doesn't take,
  so a new pin shows what has drifted. The HANDOFF's last line is `Where the work is:` from template 3 on, and `Branch/PR:` in
  older vaults; `src/markdown.ts` knows both. Its first line has a template number; raise it when the text changes. A vault's
  own copy is the user's, and is never written again.
- **A vault only goes in an empty folder outside every Git repository.** Core checks neither (tried with 0.13.1):
  `turnOnHistory` commits every file in the folder, a `.env` too, and in a folder inside a repository each vault write
  runs `git add -A` and commits the user's unfinished work there. The folder is checked again right before the first write,
  and before history is turned on, since the boxes for a Git name and email can stay open for as long as the user likes. In
  a repository by then, nothing is committed and the folder setting is not changed.
- **None is made while VS Code's environment has a Git variable that names a repository or a part of one** (`REPO_VARS`).
  Git gives its editor `GIT_INDEX_FILE`, and `git add -A` in the new vault then replaces that repository's index. A vault that exists already is opened and
  written, with those variables left out for its own Git commands ([`vault-embed.md`](vault-embed.md), SA-554).
- **History is on unless the user says no** (user, in chat, 2026-12-23), with Create Without History beside Create.
- **`VAULT_GIT` is 0 for a vault in no repository.** The server tells agents "Every write is committed to git" whenever it
  is 1, and warns them that there is no history otherwise. `gitRepoOf` looks at each start, so a vault that gets a
  repository later has its writes committed from the next session on; a server already running doesn't commit until then,
  and the next writer that does takes its writes along. It looks through links and `subst` drives.
- **When Git can't sign the first commit** the vault is kept, its new repository too, and a warning says why. The first
  change Git can commit then starts the history. Until then the server still says that writes are committed.

**The role files are SA-500's: SessionsAI: Add Agents to a Repo…** (`src/vaultAgents.ts` and `src/vaultAgentsCommand.ts`)
writes three files into a repo's `.claude/agents/`, put together from the texts in `templates/agents/`.

- **A role file is a role plus one way of working** (SA-863; tried in [`vault-ways-of-working.md`](vault-ways-of-working.md)).
  `worker.md`, `orchestrator.md` and `reviewer.md` hold only what is the same everywhere. `roleTexts` puts the part named
  "How work is done here" in at `{{WAY}}`, the same text in all three, so that it can move to one place in the vault later.
  - `ways/pull-requests.md`, `ways/local-branches.md` and `ways/in-the-folder.md` are the three starting points.
  - `ways/<way>-live-ask.md` and `ways/<way>-live-auto.md` go in at `{{LIVE}}` of the last two: a change to a live system
    waits for the user's yes, or is left to Claude Code's permission mode. They differ by way, since in Local branches a merge
    waits for a yes too.
  - `{{FRONTMATTER}}` in the worker and the reviewer becomes `isolation: worktree`, or no line for In the folder: a subagent
    with that line doesn't start where Git can't make a worktree.
  - `{{KEY}}`, `{{BASE}}` and `{{TESTS}}` are filled in last, so what the user typed is never read as a blank.
  - The roles name the part's headings (**Starting an item**, **Checking**, **Handing it over**, **Reviewing**, **After the
    yes**, **What waits for the user**), so every way has each of them once.
  - Add Agents asks which one (SA-864). The first way offered is what the folder shows (`waysFor`): a remote gives Pull
    requests, Git without one Local branches, and no Git, or no commit yet, In the folder, since the other two can't be used
    there. Ask first comes before Auto (user, in chat, 2026-12-30).
- **Each role calls `vault_get_protocol` first and holds only what its role adds** to PROTOCOL.md, so the vault's rules are
  in one place. The text of a role is the user's once written. Its comment line has a template number; raise it in all
  three when a role or a way changes. `test/vaultAgents.test.js` checks every tool they name against the bundled server.
- **A file that is there is never written over, not even after a yes.** Git may ignore it, and then nothing has the old text.
- **Without Git, nothing asks Git about the folder.** `checkRepo` says what a folder has in `Place.git`, and everything after
  it goes by that. Only a folder with no `.git` from it up counts as one without Git, also when Git can't be run. Git's own
  message is the same for a damaged `.git`, which is refused.
- **Work in the folder is saved as `"worktree": false`** in the project's entry in `agentVault.projects`. Only `false` means
  anything. An entry without it goes by `agentVault.workerWorktree`.
- **Start a Worker leaves how work is done to the role** (SA-865). Its first message (`workerPrompt`) names no branch, and says
  "to where it says to stop" to a worker with an agent. One with no agent has no file that says it, so its message has a
  sentence about pull requests that starts with "If", but for work in the folder.
- **A worker in the folder itself** (`"worktree": false`, `workerWorktree` off, or Start in the Folder Itself) has no record, so
  nothing passes it settings and the clean-up never sees the folder. `WorkerStarter` remembers it for the window
  (`inFolders`), to ask before a second one starts in the same folder, by its real path. It counts while its tab or terminal
  is open, or while its session has another here.
- **Tailor Agents with Claude… writes nothing in `.claude/agents/`** (SA-867, `src/vaultTailor.ts` and `src/vaultTailorCommand.ts`). It opens a Claude
  Code session with `templates/agents/tailor/tailor.md` as its first message, and that session makes the changes.
  - `wayParts` finds the part it may change by its heading, up to the next `## `. So no text in `ways/` may have a second
    `## `, and a test holds that. Only the message keeps Claude to the part.
  - The files must have the part once. Template 1 has none, so those are changed over first (SA-872, `src/vaultChangeover.ts`).
    The command writes new roles to `.claude/agents-new/`, and the older kind to `template-1/` in it, and puts `changeover.md` in
    front of the message. Claude copies and replaces the old files after the user's yes.
  - `templates/agents/template-1/` is what 0.6.103 to 0.6.106 shipped. Never change it: the command recognises its own copy of it
    in an `agents-new`, and a test holds the hashes.
  - The older kind is written with the values the old files have, so that a comparison shows only the user's changes. A blank
    whose line the user changed stays a blank. Its line ends are the old file's.
  - Nothing in `agents-new` is written over. A complete one is gone on with, and any other is refused until the user deletes it.
  - The `"worktree": false` entry is only told, by Claude's last message. Saved at the start, the old agents, which are still in
    use, would start without a worktree.
  - Chat here holds the message for the page and sends nothing (`TranscriptPanels.openWaiting`). `openNew`, which every other
    start uses, is as it was. A terminal sends it at once: Claude Code has no documented way to only fill its box.
  - The session gets no `--agent`, since the orchestrator's tools can't edit. A folder's `agent` setting still counts then.
    `--agent ""` turned it off on a stand-in API with Claude Code 2.1.358, but that isn't documented, so it isn't used.
- **They go in the main checkout,** where Start a Worker looks. By Claude Code's docs a worktree with a `.claude/agents` of its
  own reads only that one, so in a repo with agents in Git these have to be committed first (SA-594 refuses the start otherwise).
- **No model is set,** so a role runs on the session's own: a fixed one would spend a new user's plan without asking.
- **`tools` lists the vault's server and no other.** Inherited, a worker would get every MCP server the user has.
- **Nothing in the roles enforces "never merge without the user's yes".** The guide says so, and the command then offers the rules below.
- **Claude Code only** (user, in chat, 2026-12-24). Copilot CLI's agents are other files, with other tool names.

**SessionsAI: Add a Project to the Agent Vault…** (SA-875, `src/vaultProjectCommand.ts`) makes a project in a vault that is there, and
goes on into Add Agents with the project and folder answered (`AgentStart`).

- **Two confirmations** (SA-832), so that leaving halfway leaves a project that works. Add also saves the worker in this flow.
- **Core makes the project** (`AgentVaultHost.createProject`), and checks the key again under its write lock. It says too little when it
  refuses one, so the box checks first. `projects()` has the new one only after the next snapshot, so its key is handed on.
- **Whose a folder is** comes from the setting and from the keys the role files name (`FolderUses.projectOf`,
  `src/vaultFolderUse.ts`, which Add Agents uses too). The setting goes by key alone, for
  every vault, so only keys this vault has count, and an entry left for the new key is named before it is replaced.
- **A folder that is another project's is not saved for the new one:** Start a Worker would suggest the other project's worker there.
- `add()` is the part up to the saved folder, for a caller that has a folder picked. It asks nothing about agents.
- `forFolder()` is what Add Agents' **New project for this folder…** runs (SA-833): `add()`, then the same way on into Add Agents.
  Add Agents ends its own run first, since this one starts it again. If the folder is another project's by then, it adds no agents.

**In Add Agents the folder decides the project** (SA-833). Before, a vault with one project gave every repo that project's agents.

- `agentsFor` in `src/vaultFolderUse.ts` has every case of what the setting and the files say: a project, a question, a warning to
  go on from, or a stop. A saved folder that is gone counts as none. An archived project gets no agents.
- **It asks also when the only project has no folder saved** (user, in chat, 2026-12-31), since nothing then says where that project
  works. Not right after Create Agent Vault: the new project is handed on (`JustMade`).
- **A new project comes before the projects that work in another folder,** so Enter in a second repo makes no copy of the first one's
  agents.
- **The files' keys are read again after Add,** since the boxes can stay open for long.
- The confirmation compares each file that stays with the choice just made (`workByRole`): the way of working and live systems, not
  the base branch or the test command.
- **Only a question moves a project's workers from a folder that is there** (SA-878, `workerOffer`). The entry is read again at the
  click and after the question, so what is replaced is always what the question named. A run that adds nothing makes the same
  offer, which is the way back. The question promises that only where the old folder would offer it (`offersBack`), and else points
  to the setting. Where the three files don't agree on how work is done, `"worktree": false` stays for the same
  folder and isn't taken to another.
- An Add that started from Add a Project saves with no question, since its confirmation has said so.

**Rules that ask before a merge, release or publish**, and before the commands the user names (SA-866), are offered next
(SA-600, `src/vaultAgentRules.ts`), and also when the agents were all there already. They go in the repo's `.claude/settings.json` (user, in chat, 2026-12-24).

- **Which commands:** merging with `gh` where there is a remote, releasing with it where there is Git, `git merge` for Local branches (SA-866), and publishing by what is at the repo's root, so that a repo gets
  the few rules it can use and not all 30. `git push` is left out, since a worker has to push its branch.
- **The user's own commands** are asked for in a box of Add Agents' own, not in `askHow`, which Tailor's changeover asks too and
  which offers no rules. It comes only after the ask-first choice, or when the three files that are there still have that
  text (`howWorkIn`). Why the rules start with `*`, and what they miss, is in [`vault-ask-rules.md`](vault-ask-rules.md).
- **The file is edited as text, by insertion only,** and the result is parsed and compared before it is written. Claude Code
  2.1.357 drops a settings file with a comment, a comma too many or nothing in it whole (`get_settings`, 2026-12-24), so such a file is
  refused, not repaired. One with a byte order mark or CRLF line ends it reads.
- **An `ask` rule beats an `allow` rule and asks in every mode;** in `dontAsk`, and in `claude -p` with nobody to ask, it
  refuses. Run in Auto mode, `dontAsk` and `claude -p` (SA-866); in bypass mode it is from Claude Code's docs (permissions and
  permission-modes, read 2026-12-24). What gets past a rule, such as an option before the subcommand, is in
  [`vault-ask-rules.md`](vault-ask-rules.md).
- **A worker in a worktree gets them from the main checkout's file,** committed or not, through `mergeSettings` and
  `--settings`, also when its session is continued later (SA-604).

### 4.12 Side by side

| | 1. One extension | 2. Companion | 3. Desktop app stays |
|---|---|---|---|
| Vault UI in VS Code | Yes | Yes | No |
| Packaged with SessionsAI | One `.vsix` | Two, installed together by `extensionPack` | No |
| SessionsAI `.vsix` | About 0.9 MB on route 2 (1.2 MB with the renderer) | About 625 KB (unchanged) | 625 to 760 KB |
| Vault code consumed by | A copied build, pinned to a TV tag (chosen) | Workspace sibling | CLI or bundled core |
| Releases of the vault UI | SessionsAI's (release-manager) | TV's | TV's |
| MCP server from the extension | Yes | Yes | No |
| Effort | About 8 to 11 PRs for the UI on route 2, plus the non-UI work (4.1); 16 to 22 PRs in all on the renderer route with Jira | 11 to 15 PRs, TV's share since put higher (4.2) | 4 to 7 PRs |
| Main risk | On route 2, a second UI that follows TV's new features; on the renderer route, SA owns a 13,000-line React UI it did not write | Second publish pipeline and e2e harness in TV | Does not meet "contained within SessionsAI" |

### What a worker is given of its repo's settings (SA-608)

Claude Code doesn't load `.claude/settings.json` and `settings.local.json` of the main checkout in a worktree, so Start a
Worker passes them with `--settings`. It takes more from there than from the files, so `carriedSettings`
(`src/workerSettings.ts`) leaves out first what it would not take from the files. It is the only way from the two files to
`--settings`; a new start must go through it.

**Every start in a worker's worktree gets them, not only the first** (SA-604). `WorkerRepoSettings` (`src/workerRepoSettings.ts`)
does it for all of them: a chat, a terminal, a typed `claude --resume`, a keep-warm ping. Such a start awaits `prepare(folder)`,
which asks Git, and Claude Code when the managed settings matter (SA-610), then makes its arguments with a `handle`, which reads the
files and trust again. The worktree must be one
SessionsAI recorded when it made it, and its `.git` must still lead to the recorded repo, since a folder at that path could by
now be another repo's. When the settings can't be passed, the session starts without them and a warning says so once. The log
says once per worktree which files are passed.

**A record is a file of its own** (SA-853), `worker-worktrees/<worktree>-<hash>.json` under the extension's global storage, written
before the settings are first read and read from disk each time (`src/workerWorktreeRecords.ts`), so every window has it at once,
whatever else is saved. If it can't be written, the worktree is given back and no worker starts. Keep anything a start depends on
in a file, not in `globalState`. The records an older version kept there still count, and get their file when they are read.

A worktree named and placed as a worker's that has no record is given nothing, since only the record proves that SessionsAI made
it. When the repo has settings that the worktree lacks, a warning says so, with what to do.

**The wait for Git comes before the checks that nothing else has the session.** Two processes on one session fork its log, so
nothing new may wait between those checks and the start. Starts that wait at the same time also go on side by side, and each
can pass the checks before another has started. That holds in every folder, not only in a worker's worktree: two starts that
wait for one reply to end go on together, however far apart they were clicked (SA-619). So every start looks once more in the
very step that opens its terminal or starts its chat (`takenMeanwhile` in `src/extension.ts`, `terminalFor` in
`src/transcriptPanel.ts`). If the session is taken by then, the start begins again and finds the other one, as a later click
would, and takes along what the user has already answered (`Answered`), so nothing is asked twice. A new way to continue a
session must do the same. The tests `… puts one process on it …` in `test/activationWorkers.test.js` and `test/activationStarts.test.js` run every pair.

It works in four steps: `__proto__` keys go from both files, each file is held against the shapes of its values (below), then
filtered, and the merged JSON is checked against the same shapes and rules (`overreach`), with the user's own
`settings.local.json` as the only source for what only that file can give. If the check finds anything, only `ask` and `deny`
rules, hooks and the sandbox's blocks are passed. So a new rule belongs in the tables or in `filtered`, which both steps use.

**One value of the wrong type costs everything passed with `--settings`** (SA-614): Claude Code drops all of it, so the rules and
hooks of both files. With `sandbox.enabled: true` in it, it exits instead. In the repo itself it drops only the file with
that value. So `src/workerSettingsShapes.ts` has a shape for every key that can be passed, and of a file Claude Code would
refuse only `ask` and `deny` rules, hooks and `deny`, `denyRead` and `denyWrite` of `sandbox.filesystem` are passed. The other
file goes as if it were alone. Nothing else of the refused file goes, however harmless the wrong value: a session in the repo
doesn't get its allow rules, `env` or mode either. A file is checked before anything is filtered out of it, for the same reason.

Claude Code also refuses a file for a wrong type in 47 of the keys that are never passed, such as `autoMode`. They have their
shapes in a table of their own, `NEVER_PASSED`, which is only for this check. It takes any value of the other keys in
`NOT_A_REPOS` (run from a repo's own file, the same in all three versions), so they have none. A test names the 47.

What Claude Code does with a wrong value (run with `get_settings`, 2.1.347, 2.1.354 and 2.1.357, Windows, 2026-12-25):

| Value | Claude Code | A worker |
|---|---|---|
| Wrong type at the top, inside an object, or one entry of a list of texts | Refuses the file | Gets the file's rules, hooks and blocks |
| A bad entry in `permissions.allow`, `ask` or `deny` | Leaves out the entry | The same |
| `allow`, `ask` or `deny` that is no list | Refuses the file | As the first row. One text as `ask` or `deny` counts as a list of one |
| Anything wrong in `PreToolUse` or `PermissionRequest` hooks, or `hooks` as a list with an object in it | Refuses the file, since the hook "may be what guards the permissions declared beside it" | As the first row, without the wrong hook |
| Anything wrong in another event, `hooks` that is no object otherwise | Leaves out that part | The same |
| A word it doesn't know, for a key with fixed words, or as the kind of a marketplace's source | Refuses the file | Gets the file without that key, since a newer Claude Code may know the word |
| A wrong type for a `soft` key in the table, such as `theme` | Leaves out the key | The same |
| `null` for some of the flags | Accepts it | Passes it |
| One text for `enabledMcpjsonServers` or `disabledMcpjsonServers` | Accepts letters, digits, `_` and `-` only, but any text in a list | As the first row for any other text |
| `1e999`, which reads as `Infinity` and is `null` in the JSON passed on | Refuses the file, as for any wrong number | As the first row |

The user is told by key, never by value: a rule or hook that couldn't be passed in a warning, once per window and worktree, and
a refused file in the message that the worker started. The rest is only in the log.

**A new key needs a shape too**; a test fails without one. Take it from the real program, and check it with

```sh
npm run compile
node scripts/check-settings-shapes.mjs [--claude <path>]
```

A developer runs it by hand after adding a key, or when a new Claude Code is out. It isn't part of the tests or of a release. It
gives a real `claude` good and bad values for every key of both tables and prints where the two disagree, then puts files with one wrong value
through `carriedSettings` and checks that all rules and hooks arrive, and that what is passed for `sandbox.filesystem.ask` blocks
the same paths. No login, no turn. On 2.1.354 and 2.1.357 nothing disagrees. 2.1.347 accepts anything as `sandbox.filesystem.deny` and `sandbox.network.tlsTerminate.excludeDomains`, which it
doesn't know, and refuses a file with one text or `null` as `denyRead` or `denyWrite` whatever is beside it; the worker's rules and hooks
arrive there too. `claude` versions are in `~/.local/share/claude/versions`.

What is left:

- A type that a newer Claude Code no longer accepts, or a field of a hook that the table doesn't know, can still cost a worker
  everything until the table is changed. `onFailure` was such a field. In Chat here the user is told (below). In a terminal and
  in a keep-warm ping nothing says so.
- In three odd cases a worker gets the allow rules, `env` and mode of a file Claude Code refuses. They stay so on purpose (SA-632): no ask
  or deny rule, hook or block is lost by them, and a repo gains nothing that a valid file wouldn't give it.
  - **A wrong type for a key in neither table**, such as `quietHours`, `autoUploadSessions` or `sandbox.network.allowLocalPorts`. The
    key itself is never passed. The tables follow the settings reference, and these aren't in it (looked up 2026-12-27).
    There is no list of them to follow, and each release can add some. When the reference gets one, it goes in a table like any other.
  - **The address of an `archive` source in `blockedMarketplaces` or `strictKnownMarketplaces`.** Claude Code refuses hosts that
    are the machine itself, link-local or a cloud's metadata, also written as a number or inside an IPv6 address (run). Which
    ones is its own list, which can grow, and a copy would never be known to be complete. The two keys are never passed.
  - **A word the table doesn't have**, as in the table above. That goes for `decode` and `onExtractNoMatch` of a masked credential too.

**Chat here asks whether the settings were taken** (SA-622). A process that got a `--settings` file is sent `get_settings` right
after `initialize`, before the message. Nothing waits for the reply, and a chat that passes no such file asks nothing. The reply
means that the file was refused when `errors` has an entry for it and `sources` has no `flagSettings` (`refusedKeys`). Run with
2.1.357, and the first two rows also with 2.1.347, on Windows, 2026-12-27 and 28 (no login, no turn); a deny rule was in each file:

| Case | `errors` | `flagSettings` in `sources` |
|---|---|---|
| The file is good | Not there | Yes |
| `cleanupPeriodDays: "x"` in it | One entry, `{ file, path, message }` | No, and the deny rule is gone |
| It is good; the user's, the repo's and its local file are not | An entry for each of those, with its own `file` | Yes |
| All of them are bad | An entry for each | No |
| Bad managed settings (`--managed-settings`) | Not there, only a line on stderr | Yes |
| A bad entry in `deny`, a bad `Stop` hook or a bad `env` value | Not there | Yes, and the rest applies |
| Not JSON | One entry, with an empty `path` | No |
| `{}` | Not there | No |
| `sandbox.enabled: true` and a wrong value | No reply: it exits with 1 and names the key on stderr | |
| Refused, then `apply_flag_settings` with an effort | Still there | Yes, though the rules are still gone |

So the question goes before any `apply_flag_settings`. `message` can hold a value, so it is neither shown nor logged. The reply came
4 to 91 ms after the one to `initialize`.

When the file was refused, the chat stops the turn, then says why in the tab and in a warning, once per window and worktree. The
user decided that it is stopped, not only told: in Accept edits or Auto, the lost deny rules would have been what stopped a
command. The next message runs without the rules in the same process. A new process that refuses the file stops its first turn
again, also one that a change of permission mode or effort starts in the same tab.

- An interrupt sent before the turn begins is answered, and the turn begins anyway. So each turn that begins before the chat is
  idle again gets one more, after its `init`, as after the Stop button ([claude-stream-json.md](claude-stream-json.md),
  section 4). Run once with a real turn (2.1.357, `haiku`, Windows, with a login, 2026-12-28):

  | Time after the start | What happened |
  |---|---|
  | 0.02 s | The message was written |
  | 3.20 s | The reply to `get_settings`, 17 ms after the one to `initialize`; the first interrupt was sent |
  | 3.36 s | The reply to that interrupt |
  | 3.94 s | The turn's `init` all the same; the second interrupt was sent |
  | 4.15 s | The turn was stopped, 0.2 s after `init`, with no text and no tool call. It had replayed and logged the message |

  The same message, sent again, ran to its end in that process. A new process on the session, with a good file, applied the deny
  rule.
- If the stopped turn neither replayed the message nor logged it, the message goes back to the box. A log record can come up to
  half a second late (claude-stream-json.md, section 1a), so in rare cases it is in the transcript and in the box.
- A message sent with Send now before the reply is stopped too. Claude Code runs a written line as the next turn whatever was
  interrupted (claude-stream-json.md, section 1), so it goes back to the box only when no further turn has come for 10 s, and only
  if neither a replay nor the log has it.
- Neither that reply nor the replies to these interrupts are a sign that the process read the message. All of them can come
  before it is read, so a process that dies then gives it back (claude-stream-json.md, section 1a).

**What is not known is not passed.** A top-level key, and a key anywhere inside `permissions` or `sandbox`, is passed only when
Claude Code's settings reference says a repo's file may set it, wholly or in part. Three keys without an entry there are passed
as well: `proxyAuthHelper` and `skipWorkflowUsageWarning` under their conditions, and `sandbox.filesystem.deny` (below). Any
other is left out and logged as "not known to SessionsAI". Three of the keys the reference leaves out turned out to be
restricted in a repo's file (`proxyAuthHelper`, `sandbox.windows.backend`, `skipWorkflowUsageWarning`), so a list of what to
leave out would never be complete. When Claude Code documents a new key with the scope `Any file`, add it to `A_REPOS` in
`src/workerSettings.ts`; until then a worker doesn't get it. `get_settings` can't stand in for the reference: it shows a
made-up key of a repo's file as well, so it proves that a key is ignored, never that a repo may set it. Inside `permissions.ask`,
`permissions.deny`, hooks and every other object, such as `worktree`, names are passed as they are, apart from the ones listed.

Run with Claude Code 2.1.357 on Windows on 2026-12-25 (`initialize` and `get_settings` only, an empty
`CLAUDE_CONFIG_DIR`, throwaway repos, no login, no turn). `current_permission_mode`:

| `defaultMode` | In the repo's file | With `--settings` | As SessionsAI passes it now |
|---|---|---|---|
| `bypassPermissions` | `default` | `bypassPermissions` | `default` |
| `auto` | `default` | `auto` | `default` |
| `acceptEdits`, `plan`, `dontAsk` | the same | the same | the same |
| `acceptEdits` shared, `auto` or `bypassPermissions` local | `default` | not run | `default` |

- **Trust** is `projects["<main checkout>"].hasTrustDialogAccepted` in `.claude.json`, for a worktree too. On Windows only
  `C:/Real/Case` counts: not backslashes, a small drive letter, another case or a parent folder. A `.config.json` in
  Claude Code's config folder is read instead when it is there.
- **`settings.local.json`** needs no trust, unless Git tracks it: then its allow rules are held as `settings.json`'s are.
  Git is asked in the repo and in `.claude`, which can be a repo of its own. The answer holds for the text it was asked
  about; changed text counts as the repo's until Git has answered again.
- **A pull in progress.** A pull writes its files first and its index last, and until then Git calls them untracked: seconds in
  a large repo. It holds `index.lock` all that time. So once the text is read, and before Git is asked, a lock in either repo
  makes the file count as the repo's, and that answer isn't kept. `git rev-parse --git-path` says where the lock is. Asked over
  and over during a pull of 1,500 files (real Git, Windows): 51 times with the file there, never taken for the user's. What is
  left: a file from a checkout that was cut short, where Git removed its lock and never wrote the index, or from a tool that
  writes a repo's files without Git's lock. A lock left behind by a crash, or held by any other Git command, costs the file's
  allow rules until it is gone; the log names it.
- **`env`.** With `--debug-file`, Claude Code names each variable it ignores in a repo's file, also ones its docs leave out.
  The names in `workerSettings.ts` are those, from a file with every variable in its environment variables reference, and
  the documented families. Update them the same way.
- **From the docs only:** every other key (the Scope column of its settings reference, and the text under a key). Each documented
  key with an example was also given to Claude Code 2.1.357 in a repo's file: `get_settings` showed every key that is passed.
  That a file's value is shown doesn't mean it is used: `fastMode` is shown too.
- **The sandbox's hidden places.** An `allowRead` entry for one is dropped. Claude Code's own are its credentials file and its
  `remote` folder, in `~/.claude` and in the folder CLAUDE_CONFIG_DIR names.
- **`fastMode`** is passed only as `false`. The reference gives it the scope `Any file`, but the fast mode page says that outside an
  interactive session it is turned on with `--settings`. Run: with `true` in the repo's file, the `initialize` reply of a Chat
  here process has `fast_mode_disabled_reason: "sdk_opt_in_required"` and the model stays; with `--settings` that reason is
  gone and the model changes. `true` in the user's own settings doesn't turn it on there either (run). By the docs, not run,
  Claude Code in a terminal takes a repo's `true`; a worker doesn't get it there either.
- **Values that hold from any file** (SA-617, from the docs only: seeing what Claude Code does needs a login). For a few keys a lower file's stricter value
  holds against a higher file's. One JSON has room for one value, so there the local file's would replace it. The list is "Exceptions to managed settings
  precedence" on the settings page, plus `disableWorkflows`, whose rule is under `enableWorkflows` in the reference (every entry read 2026-12-27):

  | Key | What holds | In `workerSettings.ts` |
  |---|---|---|
  | `enableArtifact` | `false` | Only that is passed (`SOME_VALUES`): the other value is the same as none |
  | `disableArtifact`, `disableClaudeAiConnectors`, `disableRemoteControl`, `disableWorkflows`, `isolatePeerMachines`, `permissions.blockReadsOutsideWorkingDirectories`, `permissions.blockWritesOutsideWorkingDirectories` | `true` | The same |
  | `maxEffortLevel`, at the top and per model in `modelSettings` | The lowest | `withLowestCaps`. A model's own cap replaces the top-level one of its own file only |
  | `remoteControlAtStartup`, `crossSessionInbound` | `false`; the stricter | Only `false` and `refuse` were passed already |
  | `useAutoModeDuringPlan`, `syncClaudeAiSkills`, `syncClaudeAiPlugins` | `false` | Nothing to do: only the user's own local file can set them |
  | `permissions.denyInsteadOfPrompting`, `autoMode.classifyAllShell` | `true` | Never passed: not a repo's to set |

  `disableAllHooks`, `disableAgentView`, `disableBundledSkills`, `disableSkillShellExecution` and `enableWorkflows` have no such rule between files in the
  docs, so the local file's value wins, as for any other key. `forceLoginMethod: "claudeai"` in any file also hides the keyless Console sign-in; with
  `console` in the local file a worker doesn't get that. It is only about signing in.
- **`sandbox.filesystem.deny`** is in no docs page, but Claude Code adds its entries to `denyRead` and `denyWrite`, beside the ones
  already there, from a repo's file and from `--settings` alike (run, `get_settings`). An entry can be `{ path, access }`, where
  `access: "write"` makes it a `denyWrite` only. It is passed as it is, since it can only block. 2.1.354 and 2.1.357 were seen
  to read it; 2.1.347 ignores it, from both places. It takes a list of texts and of entries with a `path`; one level of a list
  of texts, in the list or as the `path`, is flattened before it is passed. A text, an object or `null` instead of the list
  makes it refuse the file, unless the same `filesystem` has an `ask` key: then they count as a list of one, or none (run).
- **`sandbox.filesystem.ask`** goes as `denyRead` and `denyWrite`. Approving an entry of `--settings` also gives write access,
  one of a repo's file doesn't, and no field of an entry says which. Claude Code can't ask in Chat here anyway. It takes `ask` in
  any form, so `plainFilesystem` writes it as plain lists. An entry with `access: "write"` blocks only writing, but only when all
  of it is right: `path` a text or a list of texts, `reason` a text, `yesLasts` `session`, and no other field. Any other entry
  blocks reading and writing for every text in it, at any depth and under any name but `access`, `reason` and `yesLasts`, and for
  a name with a `/` or `~` in it. A list in the list is such an entry too (run on 2.1.354 and 2.1.357; 2.1.347 doesn't know `ask`).
- **`denyRead` and `denyWrite` as one text or `null`** count as a list of one, or none, only when `ask` or `deny` has a path to add to
  that list: an entry with `access: "write"` adds to `denyWrite` only, and an `ask` without a path, such as `null` or `[]`, to
  neither. Else Claude Code refuses the file (run on 2.1.354 and 2.1.357). `plainFilesystem` does the same.
- **`allowRead` and `allowWrite` beside an entry of `ask` without a path**, such as `null`, `[1]` or `["~/a", {}]`, but not `[]`: Claude Code
  uses neither (SA-632, run on 2.1.354 and 2.1.357, the same from a repo's file), so `plainFilesystem` leaves out both. It also takes any
  value for them there, but a wrong one still costs a worker the file's allow rules, `env` and mode. That stays so on purpose: 2.1.347
  doesn't know `ask` and refuses such a file, and a worker there must not get more of it than a session in the repo.
- **Masked credentials** are never passed, but Claude Code refuses the file for a wrong one, so all their fields have a shape (SA-632,
  run): `extract` is a regular expression with a group in it, `maskClaims` a list with a text in each entry, and only beside
  `decode`. A masked file can't end in `/`, and a variable with `decode` can't have `extract`, or `onExtractNoMatch` other than
  `warn`. Beside `mode: "deny"` it looks at none of these. The pattern is a repo's, so it is only compiled, never run on a text.
- **Marketplaces.** The docs name only examples of the headers dropped from a repo's inline plugin entries, so the ones that
  sign in are listed instead. A `headersHelper` of a repo's file runs without credential variables, one of `--settings` with
  them, so none is passed. `additionalMarketplaces` is passed as `extraKnownMarketplaces`: with one name in each file, both would
  be in the one JSON, where Claude Code ignores the first.

**A rule with one leading slash is passed as an absolute one** (SA-609). `Read(/secrets/**)` counts from the session's folder in a
repo's file, but from the settings file's own folder with `--settings`, so there it matched nothing in the worktree. `rooted`
writes the worktree's root into it: `Read(//c/code/repo/.claude/worktrees/…/secrets/**)`. Run with real turns on 2.1.357, Windows,
2026-12-26, in a throwaway repo:

| Rule | In the repo's file, session in the repo | With `--settings`, session in the worktree |
|---|---|---|
| deny `Read(/x/**)`, `Edit(/x/**)` | Blocks | Does nothing |
| ask `Read(/x/**)` | Asks | Does nothing |
| allow `Edit(/x/**)` | Not run | Does nothing |
| Each of them as `//c/<worktree>/x/**` | Not run | Works, in any case of the path |
| The same, for a folder with `[` or `]` in its name | Not run | Works only with `\[` and `\]`. Spaces and `( ) { } ! # '` need nothing |
| deny `Read(x/**)` | Not run | Blocks |
| A hook's `if: "Read(/x/**)"` | Runs for that path only | The same, so it is passed as it is |
| `additionalDirectories` with `../x` | Not run | Counts from the session's folder, so it is passed as it is |

- Only `Read` and `Edit` rules are written anew. By the docs, `Write`, `Glob` and `Grep` rules with a path never match. A lone
  `/` stays as it is: what it matches isn't documented, and as an absolute path it would be the whole worktree.
- A worktree reached through a link gets `deny` and `ask` rules for both of its paths. An `allow` rule goes for the path the session
  starts in only. By the docs, both paths have to match for it to apply, so Claude Code may still ask there (not run).
- A network path has no form in a rule, so for a worktree on one the rules stay as they are, and the log says so.
- Not run: the form off Windows (`//home/…`, from the docs), and `\` before `*`, `?` and `\`, which only names off Windows have.
- Relative paths of the sandbox may have the same problem. Windows has no sandbox to run it in (SA-637).

**Some entries go only while the user's or the organization's settings lock them** (SA-610). Claude Code ignores them in a repo's
file then, but takes them from `--settings`. `LOCKS` in `src/workerSettings.ts` has what each setting takes out, and the last check
uses it too. When Claude Code can't say which managed settings apply, everything they could take out goes.

Run on 2.1.347, 2.1.354 and 2.1.357, Windows, 2026-12-28 (control requests only, managed settings from `--managed-settings`). Windows has
no Bash sandbox, so with `enabled` and `failIfUnavailable` on in the user's settings Claude Code exits, unless the repo's `false`
for one of them counts:

| What is on | The repo's `false`, in its file | Passed as it is | As SessionsAI passes it |
|---|---|---|---|
| Nothing | Counts | Counts | Counts |
| Managed `sandbox.allowUnsandboxedCommands: false`, with or without a managed `enabled`; also `"false"` or `1` | Ignored | **Counts** | Ignored |
| Managed `sandbox.network.allowManagedDomainsOnly: true`, with or without `enabled` | Ignored | **Counts** | Ignored |
| The user's own `allowUnsandboxedCommands: false` | Counts | Counts | Counts |

| What is on | The repo's `autoMemoryDirectory`, in its file | Passed as it is | As SessionsAI passes it |
|---|---|---|---|
| Nothing | Used | Used | Used |
| `permissions.blockReadsOutsideWorkingDirectories`: the user's, managed or the repo's own | No memory folder | **Used** | Not used |
| The user's `blockWritesOutsideWorkingDirectories` | Used; by the docs, not written to | Used | Not used |

In a linked worktree with the file committed, what SessionsAI passes gives the same as the file in the repo, in every row.
`node scripts/check-settings-locks.mjs [--claude <path>]` runs all of this again.

- **Only read** (/sandbox-admin-config and /settings-reference, 2026-12-28): every other sandbox entry in `LOCKS`, the `Edit` and
  `WebFetch` allow rules, and the rows for `strictAllowlist`, denied paths and domains, and the user's `filesystem.ask`. They need
  macOS, Linux or WSL2 to run.
- **Not proven:** that a passed `additionalDirectories` opens a folder under the read or write block. That needs a real turn. It is left out
  because the docs say a repo's doesn't count there.
- Where the docs say "some" entries of a key, all go. So a worker can be asked or refused more than a session in the repo.
- **The user's own `settings.local.json`** keeps what also counts outside the sandbox (`additionalDirectories`, `autoMemoryDirectory`,
  `autoAllowBashIfSandboxed`, allow rules): the user could put it in `~/.claude/settings.json` as well. The sandbox's own entries go from it too, as in
  Claude Code.
- **A block in a file Claude Code refuses** for a value of the wrong type is off, in the repo's file and in the user's (2.1.357, the same script).
  In the repo's it takes nothing out here either. In the user's own `settings.json` it still does, on purpose: the user meant it.
- **The managed settings are what Claude Code reports** (`DefaultsProber`, no model), asked for only when `needsManaged` finds an entry they could take
  out, and kept for 30 minutes. A start waits 5 seconds at most (`MANAGED_WAIT_MS`); measured, it was under one. A user who requires the sandbox on a computer
  without one gets no answer, since Claude Code exits.
- Not seen: managed settings from a file, the registry or a server.

## 5. What the integration adds beyond moving the UI

| Idea | Needs the integration? |
|---|---|
| **The session's vault item beside it.** A session's `gitBranch` (already parsed, `src/sessionParser.ts`) matches an item whose assignee is `<role>@<branch>` or whose `branch` link names that branch. Show its key, status and summary on the sidebar row and in the transcript header. | Either way. With a companion, through `itemsFor`. Without one, through a read path in SA (option 3). |
| **The latest HANDOFF in Session details.** The item's last `HANDOFF` comment beside SessionsAI's own hand-off (`src/handoff.ts`). | Either way, as above. |
| **Start a worker on an item.** From the vault panel or the sidebar: a new Claude Code session with `--agent ext-worker` (SessionsAI already passes `--agent`, `src/agents.ts`) and the first prompt "Work SA-N". | Either way for SessionsAI's side; starting it from the vault panel needs the integration. |
| **The vault MCP server for SessionsAI's sessions.** Option 5. | Needs the bundled server, so options 1 or 2. |
| **Show the item a running agent claimed.** When a session calls `vault_claim` (an `mcp__agent-vault__vault_claim` tool call in its log, which `src/handoff.ts` already lists by server), link the session to that key. | Either way: it is read from the session's log. |
| **Open the session from an item.** The item's detail panel lists the sessions on its branch, and opens their transcripts. | Needs the integration (the panel would be the companion's or SA's own). |
| **Review state.** An item `in_review` with a `PR #N` link shows the PR's checks beside the session. | Either way. |
| **Usage gate for workers.** `scripts/usage-now.mjs`'s thresholds shown before starting a worker. Built in SA-460 (`src/workerUsageGate.ts`): the stored Plan usage figures, or Check now's `UsageChecker` when they are over five minutes old, against `agentVault.workerUsageWarnFiveHour`/`Weekly` (85/97). | Either way. |

## 6. Decision and build order

**Decision (user, in chat, 2026-12-09): option 1, one extension, with a copied build.** This replaces the first
version's recommendation of option 2 (a companion extension built in the todo-vault repo), which stays in 4.2 as the
alternative considered. SessionsAI ships the vault core, the MCP server and the vault UI in its own `.vsix`. The
todo-vault repo builds and smoke-tests an "embed" target attached to a tag or release, and a SessionsAI sync script
pulls a pinned tag into one `linguist-generated` folder (4.1).

**The TV orchestrator's reasons** (its opinion, relayed on SA-419 after the spikes, for a user who only uses the agent
vault):

- **One install either way.** The user installs one thing with option 2 as well, since the companion's `extensionPack`
  brings SessionsAI. Option 1 costs less.
- **No second Marketplace pipeline,** with its publisher token, in the todo-vault repo.
- **No TV VS Code e2e harness** for a webview (the desktop's Playwright-on-Electron scenarios do not carry over).
- **No versioned API between two extensions** to keep compatible on both sides.
- **A vault fix lands at SessionsAI's next release,** once its pin is bumped. The TV orchestrator called that mostly
  sequencing, not a cost.

The user's own reasons, in chat: one extension is preferred, the vault's size in the `.vsix` (about 1.2 MB) is not a
concern, and only the agent vault is used.

**UI decision (user, in chat, 2026-12-09, after SA-428):** route 2, native SessionsAI views, built in waves
([`vault-ui-native.md`](vault-ui-native.md)). The embed target ships no renderer. **List is enough:** a status-grouped
list with a picker offering only legal moves, and no board for now. **Jira is not needed yet** (4.10). The first wave
edits descriptions as markdown text, with rich text a later item.

What stays as decided in section 8: agent vault only, the desktop app stays, the workflow is for anyone who installs
SessionsAI, Jira in VS Code is left for later (draft-from-a-sentence stays desktop-only), and both UIs stay editable.

### Build order

The items below are filed: TV items under epic TV-48 by the TV orchestrator, SA items under SA-419 by the
orchestrator. Each step names its keys.

1. **Done, SA:** the MCP spike ([`vault-mcp-spike.md`](vault-mcp-spike.md)) and the webview spike
   ([`vault-webview-spike.md`](vault-webview-spike.md)), and SA-426's Node 20 and VS Code 1.90 runs (section 7; the
   floor is now VS Code 1.123 and Node 24, SA-441).
2. **TV:** TV-40, the version injected at build time (a generated module before `tsc`, or esbuild replacing
   `version.ts`; section 3.2), so the server and core bundle into CommonJS with no shim.
3. **TV:** move `VaultService` into a host-neutral module (TV-49, then TV-50 switches the desktop to it); the embed
   build target (TV-51: `mcp-server.cjs`, `host.cjs`, a notices file and `embed-manifest.json`, no renderer) with a
   CI job and smoke test, and the release the build is attached to (TV-52). `VaultApi`, the host service and the MCP
   server's args and env become a plan-first contract.
4. **SA, SA-429:** the sync script (like `scripts/sync-prices.mjs`) pinned to a TV release, the `linguist-generated`
   folder.
5. **SA:** the vault folder setting (agent vault only: it refuses or warns on the personal vault) is added by SA-430,
   and SA-433 opens the agent vault in the extension host through the bundled `VaultService`. **Jira is not needed
   yet** (4.10): the secrets part waits. TV-53 and TV-54, which move the Jira push host code (`jira-push.ts` and its
   neighbours) into `packages/host`, are filed, and SA does not need them until Jira comes back.
6. **SA, SA-430 (done: `claudeSessions.agentVault.folder` and `.giveToSessions`, `src/vaultServer.ts`) and SA-431:** the MCP server for the sessions SessionsAI starts (option 5), under `agent-vault`
   (SA-430 for Claude sessions, SA-431 for Copilot CLI), with the rules in 4.6:
   `VAULT_GIT=1` for every vault in a Git repository, `VAULT_DIR` checked first, `ELECTRON_RUN_AS_NODE=1` with VS Code's executable, a setting to
   turn it off, the server's version and build named in the session's details, and a config file path for the
   terminal commands and Copilot CLI (`--additional-mcp-config @<file>`). Also a SessionStart-hook change so
   `vault-server-status` knows about injected servers (a later TV item).
7. **SA, route 2 (native views):** SA-433, the vault service in the extension host; SA-434, the sidebar view with the
   ready set and items by status; SA-435, the item panel, read (the latest `HANDOFF` pinned, dependencies); SA-436,
   the item panel, edits (status and priority pickers with legal moves only, fields, a comment, the description as
   markdown text). No renderer, so the webview spike's findings on theme, CSP, keys, drops and state do not apply to
   these views. They stay in [`vault-webview-spike.md`](vault-webview-spike.md) for the route not taken, and for a rich
   editor later. The logic move in TV (rank order, form rules, the link allowlist) is TV-55 (core, plan-first) and
   TV-56 (the desktop switches to it); SA-435 depends on TV-55.
8. **SA, route 2:** the items beside sessions (section 5): SA-437, the item chip on sidebar rows and in the transcript
   header, and an item's sessions in its panel; SA-438, "Start a worker on this item". The latest `HANDOFF` in Session
   details and the item a running agent claimed are in section 5 and not yet an item of their own.
9. **SA:** packaging checks (`npx vsce ls`, `.vscodeignore`), third-party notices (4.9), and the listing's `git`
   requirement and Jira statement (4.10).
10. **Last, SA and TV:** generic role templates, the protocol and the plugin or setup command (option 4), so the
    workflow reaches anyone who installs SessionsAI (4.11). Creating a vault is done (SA-499), and so are the role
    templates (SA-500).

### TV items

- **TV-40** (filed, plan-first): bundle the MCP server and CLI into CommonJS without the version shim. Item 1 of the
  first version of this note.
- **TV-41** (filed, light): correct the desktop single-instance lock comment (`createFileExclusive` ended the shared
  key; only `index.lock` contention remains, section 2.7). Item 5 of the first version.
- **TV-43** (filed, light): stop a drop with no file path from linking the app's launch folder (`attachPaths` resolves
  `''` to the working folder). A desktop bug today.
- **TV-44** (filed, held): load the editor's base styles from `index.css` (tiptap `injectCSS: false`) so the
  renderer's CSP can drop `'unsafe-inline'`. Not needed by SA on route 2; the TV orchestrator's view is to keep it as
  desktop hardening.
- **TV-45** (filed, held): open every link in the item view through `openTarget`'s scheme allowlist, and stop a handled
  click from also reaching the host. Same: kept as desktop hardening.
- **Embed target:** move `VaultService` into a host-neutral module, add the embed build, its CI job and smoke test, and
  the tagging rule (step 3 above). Filed as TV-48, with children TV-40, TV-49, TV-50, TV-51 and TV-52 (4.1). It
  replaces the first version's item 2, `apps/vscode`, which was option 2's companion.
- **TV-53 and TV-54** (filed): move the Jira push host code into `packages/host`. Not needed by SA until Jira comes
  back ("not needed yet", 4.10).
- **The logic move** (rank order, form rules, and the link allowlist from the desktop's main process and renderer into
  the core or host package, so both UIs call one copy): filed as **TV-55** (core,
  plan-first) and **TV-56** (the desktop switches to it). SA-435 depends on TV-55. It is 1 to 2 TV PRs, with 1 more later for the rich editor's mapping.
- **`packages/ui` extraction** (the renderer and `src/shared` into a shared workspace): only for the renderer route,
  which was not chosen. Not filed. This is the first version's item 3, narrowed.
- **Let a second launch of the desktop app open an item by key:** not filed, only for option 3 and for an "Open in the
  vault app" action. Item 4 of the first version.
- **Theme class, attach-from-bytes and state across hides:** renderer changes for the webview. Not filed, and not
  needed on route 2.

## 7. Open checks

The two spikes ran in real tools: the MCP spike against Claude Code 2.1.340 and Copilot CLI 1.0.123 (help text only),
the webview spike in VS Code 1.150.0. Answered:

- **`--mcp-config` and a same-named server in the user's config:** the `--mcp-config` entry wins whole, in every scope,
  silently, with no env merged ([`vault-mcp-spike.md`](vault-mcp-spike.md) section 3).
- **VS Code's own Node:** `process.execPath` with `ELECTRON_RUN_AS_NODE=1` runs the server, also when Claude Code
  starts it; `ELECTRON_RUN_AS_NODE=1` has to be in the entry's env (spike section 4).
- **Copilot CLI:** `--additional-mcp-config` takes JSON or `@<file>`, and the later source wins on a name clash (spike
  section 6, from `--help`, not run in a session).
- **The React UI in a webview:** it renders and takes writes. Keyboard: Ctrl+K and Ctrl+B conflict with VS Code, zoom
  is dropped, the rest reaches the page. A dropped file arrives with no path (Shift-drop from the OS gives bytes;
  Explorer drags never arrive). Links open twice, the theme follows the OS, and state is lost when the tab hides
  ([`vault-webview-spike.md`](vault-webview-spike.md) sections 3 and 5).
- **A view in SessionsAI's activity bar container:** another extension can add one, and it falls back to the Explorer
  when SessionsAI is absent (webview spike section 3.7).
- **The Node and VS Code floor (SA-441):** SessionsAI's floor is VS Code 1.123 (`engines.vscode` `^1.123.0`), the
  first release on Node 24: Electron 42.2.0 with Node 24.15.0 in the desktop extension host, and Node 24.15.0 in the
  remote server (SSH, WSL, Codespaces). The extension bundle targets `node24`, and so does the vault embed bundle
  (TV-51, synced by SA-429). The runs below are history from the old floor.
- **Node 20 (SA-426, old floor):** the bundled server and core ran on Node 20.20.2 and under VS Code 1.90's own
  `Code.exe` (Node 20.9.0), when the floor was `^1.90.0` ([`vault-mcp-spike.md`](vault-mcp-spike.md) sections 5
  and 8). Not rerun on Node 24.
- **VS Code 1.90 and `contributes.mcpServerDefinitionProviders` (SA-426, old floor):** 1.90 activated an extension that
  declares it and ignored the key; `registerMcpServerDefinitionProvider` was absent (spike section 7). Every VS Code
  from 1.101 has the function, so at the 1.123 floor a call to it needs no guard.

- **`--resume` and `--session-id` with `--mcp-config` (SA-430):** run in Claude Code 2.1.341, with a throwaway
  `CLAUDE_CONFIG_DIR` and a throwaway vault, haiku and `-p`. `--mcp-config <file> --session-id <uuid> … --name <n> <prompt>`
  started a session with that id (its log is `<uuid>.jsonl`, with the name as its custom title), and
  `--mcp-config <file> --resume <uuid> … <prompt>` resumed it. Both listed `agent-vault` as `connected`, `source:
  dynamic`, and read the throwaway vault. `--mcp-config` is variadic (`<configs...>`), so SessionsAI puts it first,
  never just before a positional prompt.

Still open:

- **A held update on Windows:** whether a vault server started from `Code.exe` by a long-lived Claude session blocks a
  VS Code update. Untested.
- **The board's drag and drop (dnd-kit) in a webview,** and the no-op `when` keybindings for Ctrl+K and Ctrl+B: neither
  was tried, and neither is needed on route 2 (a list, no embedded renderer).
- **A plugin's stdio server** pointing at a file inside the plugin (`${CLAUDE_PLUGIN_ROOT}`), for option 4. Not tried.

## 8. Questions for the user

All five questions from the first version, and the UI question added since, are answered (user, in chat, 2026-12-09), and the TV-7 decision is recorded.

1. **One `.vsix` or two?** Answered: **option 1, one extension, with a copied build.** The choice waited for the two
   spikes, and was made after the TV orchestrator's opinion (section 6).
2. **Should the personal vault come along?** Answered: **agent vault only.** A VS Code vault UI opens the agent vault
   only (4.7).
3. **Does the desktop app stay?** Answered: **it stays,** for the personal vault and as a fallback for the agent vault.
4. **Who is the workflow for?** Answered: **anyone who installs SessionsAI.** Generic role templates and the plugin or
   setup command are planned build work (4.11, last step of the build order).
5. **Jira and the Claude API key in VS Code?** Answered: **Jira only**, and later revised to **Jira not needed yet**
   (user, in chat, 2026-12-09, after SA-428): the agent vault is not pushed to Jira today. Draft-from-a-sentence, which
   needs the Anthropic API key, stays desktop-only (4.10).

**TV-7, read-only review mode:** answered as "both editable". No read-only mode for now, both UIs stay editable, and
TV-7 stays on hold in TV.

6. **Where does the vault UI in VS Code come from?** Answered (user, in chat, 2026-12-09, after SA-428): **route 2,
   native SessionsAI views**, built in waves, and not the vault's React renderer (which the webview spike proved
   works) or a hybrid. **List is enough:** a status-grouped list with a legal-moves picker, no board for now. The first
   wave edits descriptions as markdown text, with rich text a later item. Steps 7 and 8 of the build order are SA-433
   to SA-438. The reasoning is in [`vault-ui-native.md`](vault-ui-native.md).

Nothing is open for the user now.
