# Bringing the agent vault into SessionsAI

Investigation for SA-420 (epic SA-419): can the vault (the task store the agents work from, and the desktop app over
it) live inside VS Code beside SessionsAI, as one extension, as a companion extension, or some other way, so that the
agent workflow is packaged with SessionsAI? This note describes the vault from its code, compares the options, and
records the decision, a build order and the questions that were put to the user.

**Status.** The first version of this note (PR #431) recommended option 2, a companion extension. Two spikes then ran
([`vault-mcp-spike.md`](vault-mcp-spike.md) and [`vault-webview-spike.md`](vault-webview-spike.md)), the TV
orchestrator reviewed the note and both spikes, and the user decided on 2026-12-09: **option 1, one extension, with a
copied build** (section 6). The option 2 analysis stays in section 4 as the alternative that was considered. Where the
code lives (4.1) and the build order (section 6) follow the decision. Where the UI itself comes from is still open
(SA-428, section 8).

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
  up to 500 items, scratch notes, git status, trash count), and every write answers with a fresh snapshot that
  replaces it.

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
registers 36 `vault_*` tools and an item resource. Its `instructions` block is built at start-up because it reports
whether git is on. Stdio is deliberate: a comment there warns that an HTTP transport would bring the SDK's `hono`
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
commit is best effort: a failure is recorded for the history banner and never fails the write. Nothing serializes
writers across processes. What keeps several of them safe is in the core:

- every writer reloads from disk before it writes, so the rule is last write wins over fresh state;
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

SessionsAI's `engines.vscode` is `^1.90.0`; the installed `@types/vscode` is 1.140.0. Checked against the published
`@types/vscode` 1.100.0 and 1.101.0:

| API | First in | Note |
|---|---|---|
| `lm.registerMcpServerDefinitionProvider`, `McpStdioServerDefinition`, `McpHttpServerDefinition`, `contributes.mcpServerDefinitionProviders` | 1.101 (absent from 1.100) | The provider must be declared in `contributes` with the same id. Servers are for "the language model" of VS Code's chat. `McpStdioServerDefinition`'s docs say a Node server "may use `process.execPath` to use the editor's version of Node.js". |
| `window.registerWebviewViewProvider`, `window.createWebviewPanel` | before 1.90 | SessionsAI already uses both. |
| `ExtensionContext.secrets` (`SecretStorage`) | before 1.90 | Present in 1.100. |
| `Extension.exports`, `extensions.getExtension` | before 1.90 | How a companion hands SessionsAI an API. |
| `extensionDependencies`, `extensionPack` | manifest fields | Not API: in `package.json`. Behaviour as the extension manifest reference describes it, not tried here. |

Registering an MCP server therefore means raising `engines.vscode` to `^1.101.0`, or keeping 1.90 and calling the
function only when `vscode.lm.registerMcpServerDefinitionProvider` exists. Whether VS Code 1.90 to 1.100 tolerates
the unknown `contributes.mcpServerDefinitionProviders` point: VS Code 1.90's source ignores `contributes` keys it has
no point for, so most likely yes, but it was not run (section 7, SA-426).

## 4. The options

### 4.1 Option 1: one extension (the decision)

The vault core is bundled into SessionsAI. The vault UI runs in a SessionsAI webview panel, with `window.vault`
replaced by a message bridge to a port of `VaultService` in the extension host. The MCP server ships in the `.vsix`
as its own file. The user chose this option on 2026-12-09, with a copied build (below).

- **Reuses:** the core as-is; `VaultService` with Electron removed (the spike bundled it unchanged: it has no
  Electron import); the React UI as-is behind a `window.vault` shim, if SA-428 keeps it; the `VaultApi` types; the MCP
  server, once its version is injected.
- **Rewrites:** `src/main/index.ts`'s handlers against the VS Code APIs in section 2.4 (about 60 channels, mostly
  one-line forwards; the spike's handler map was about 200 lines); the preload as a webview-side bridge (about 50
  lines); secrets onto `SecretStorage`; the theme onto VS Code's theme variables; file drop (section 2.4); the
  desktop's Playwright e2e scenarios onto SessionsAI's e2e harness.
- **Where the code lives: a copied build.** SessionsAI needs the vault's built code at build time and in CI, from a
  clean checkout, and the todo-vault packages are not on npm.
  - **TV builds an "embed" target** and attaches it to a tag or release: `mcp-server.cjs`, the core and host
    `VaultService` as `.cjs`, and the renderer bundle (`.js` and `.css`) if SA-428 keeps the React renderer. TV CI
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
- **Size:** about +600 KB to the `.vsix` (minified MCP server 180 KB, minified UI 285 KB, core in the extension host
  135 KB, all gzipped), so from 621 KB (0.6.100) to about 1.2 MB. Loading the core lazily from its own `dist/` file on
  first use would keep the 1.5 MB `dist/extension.js` from growing for users who never open a vault.
- **Effort, revised after the spikes and the decision:** about 16 to 22 PRs on the React-renderer route (pending
  SA-428, which may change the UI part).
  - *Not UI:* 5 in TV, filed under TV-48: TV-40 (version), TV-49 (`VaultService` into `packages/host`), TV-50 (the
    desktop switches to it; two PRs because core lands before desktop), TV-51 (the embed target) and TV-52 (the CI job,
    smoke test and tag attachment). In SA: the sync script and generated folder (1); the MCP server wiring (1 to 2);
    packaging checks (1).
  - *UI, renderer route:* 6 to 9 from the webview spike, with e2e at the top of its range because the board's dnd-kit
    drag and drop was not tried. TV-44 and TV-45 (two small desktop PRs, held on SA-428) count only on this route. It
    adds 1 if the renderer and `src/shared` are extracted into a `packages/ui`
    workspace, which the TV review called a maintainability choice and not a need: the spike built the renderer in
    place with `--tsconfig=apps/desktop/tsconfig.web.json`.
  - *Jira:* about 1 more in TV and 2 to 3 in SA (an estimate, not measured). The push code lives in the desktop app,
    not the core: the core has the client and mapping helpers, but the push orchestration is
    `apps/desktop/src/main/jira-push.ts` (about 537 lines, importing `app` from `electron`), with `jira-mapping.ts`,
    `jira-credential.ts` and `jira-names.ts` beside it and `secrets.ts` on `safeStorage`, about 1,000 lines in all.
    The TV half moves that code into `packages/host` behind a host-supplied path and secret store, the same pattern as
    TV-49 but outside its scope. It is plan-first under the contract rule and not filed. The SA half is credentials on
    `SecretStorage`, the settings, mapping and push screens through the bridge, and their e2e. The spike left the Jira
    calls stubbed.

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

- **`VAULT_GIT=1` is mandatory.** Without it nothing is corrupted, but that server's writes land uncommitted, and the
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
- the `.vsix` size stays small (about 1.2 MB in option 1);
- **Jira and the Claude key (decided, user, in chat, 2026-12-09):** "Jira in VS Code, draft-from-a-sentence
  desktop-only". The Jira push comes into the VS Code UI, with its credentials in `SecretStorage` (the counterpart of
  the desktop's `safeStorage`). Draft-from-a-sentence sends text to the Anthropic API with the user's own key, and
  stays in the desktop app, so the VS Code build needs no Anthropic key and its listing makes no such claim. The Jira
  push sends item text to the user's own Jira site, which the listing should say. The UI effort in 4.1 counts the
  Jira screens;
- an `extensionPack` member must itself be on the Marketplace.

### 4.11 The role files and `PROTOCOL.md`

| | Options 1 and 2 | Option 3 |
|---|---|---|
| `PROTOCOL.md` | Stays in the vault folder. The extension can print it into sessions it starts (`--append-system-prompt`) instead of a hook, or the MCP server can serve it as a resource. | Unchanged |
| Role files and skills | Stay repo-specific and gitignored for SA and TV. For a new user: a "Set up the agent workflow in this folder" command that writes generic role files from templates, or option 4's plugin. | Unchanged |
| Hooks | Usage check and protocol print move into SessionsAI where they apply to sessions it starts; `vault-server-status` is no longer needed once the server ships in the `.vsix`. | Unchanged |

**Decided (user, in chat, 2026-12-09): the workflow is for anyone who installs SessionsAI**, not only this machine.
Shipping it means generic templates of today's roles, without SA's and TV's paths, the protocol, and the vault server,
reaching a new user through a setup command or option 4's plugin. Generic role templates and the plugin or setup
command are planned build work (the last step of the build order in section 6), no longer a question. Which of the
two carries them is for that item to settle.

### 4.12 Side by side

| | 1. One extension | 2. Companion | 3. Desktop app stays |
|---|---|---|---|
| Vault UI in VS Code | Yes | Yes | No |
| Packaged with SessionsAI | One `.vsix` | Two, installed together by `extensionPack` | No |
| SessionsAI `.vsix` | About 1.2 MB | About 625 KB (unchanged) | 625 to 760 KB |
| Vault code consumed by | A copied build, pinned to a TV tag (chosen) | Workspace sibling | CLI or bundled core |
| Releases of the vault UI | SessionsAI's (release-manager) | TV's | TV's |
| MCP server from the extension | Yes | Yes | No |
| Effort | 16 to 22 PRs with Jira (4.1) | 11 to 15 PRs, TV's share since put higher (4.2) | 4 to 7 PRs |
| Main risk | SA owns a 13,000-line React UI it did not write | Second publish pipeline and e2e harness in TV | Does not meet "contained within SessionsAI" |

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
| **Usage gate for workers.** `scripts/usage-now.mjs`'s thresholds shown before starting a worker. | Either way. |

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

What stays as decided in section 8: agent vault only, the desktop app stays, the workflow is for anyone who installs
SessionsAI, Jira comes into VS Code (draft-from-a-sentence stays desktop-only), and both UIs stay editable.

### Build order

The orchestrator files these under SA-419 (SA items) or proposes them to TV (TV items). "Pending SA-428" marks a step
whose shape depends on where the UI comes from (the vault's React renderer, SessionsAI-native views, or a hybrid).

1. **Done, SA:** the MCP spike ([`vault-mcp-spike.md`](vault-mcp-spike.md)) and the webview spike
   ([`vault-webview-spike.md`](vault-webview-spike.md)). SA-426 still owes the Node 20 and VS Code 1.90 runs (section 7).
2. **TV:** TV-40, the version injected at build time (a generated module before `tsc`, or esbuild replacing
   `version.ts`; section 3.2), so the server and core bundle into CommonJS with no shim.
3. **TV:** move `VaultService` into a host-neutral module; the embed build target (`mcp-server.cjs`, core and host
   `.cjs`, the renderer bundle if SA-428 keeps it) with a CI job and smoke test; the tag or release the build is
   attached to. `VaultApi`, the host service and the MCP server's args and env become a plan-first contract.
4. **SA:** the sync script (like `scripts/sync-prices.mjs`) pinned to a TV tag, the `linguist-generated` folder.
5. **SA:** the vault folder setting (agent vault only: it refuses or warns on the personal vault) and the extension
   host's vault service on the copied code, with Jira and secrets on `SecretStorage`. The Jira part depends on a TV
   item that moves the push code (`jira-push.ts` and its neighbours) into `packages/host` behind a host-supplied path
   and secret store (plan-first, not filed).
6. **SA:** the MCP server for the sessions SessionsAI starts (option 5), under `agent-vault`, with the rules in 4.6:
   `VAULT_GIT=1` always, `VAULT_DIR` checked first, `ELECTRON_RUN_AS_NODE=1` with VS Code's executable, a setting to
   turn it off, the server's version and build named in the session's details, and a config file path for the
   terminal commands and Copilot CLI (`--additional-mcp-config @<file>`). Also a SessionStart-hook change so
   `vault-server-status` knows about injected servers (a later TV item).
7. **SA, pending SA-428:** the vault panel and its bridge, CSP, theme, keyboard, state across hides, file drop, links,
   the board, and the Jira screens, and e2e for them. On the React-renderer route the spike's findings apply:
   - Theme: the light palette moves to a class set by the host (Electron from `getTheme`, the webview from
     `body.vscode-light`); `tokens.test.ts` stays as it is; the VS Code bridge covers surface tokens only, mapped onto
     `--vscode-*` variables. High contrast comes later.
   - CSP: `style-src <cspSource> 'unsafe-inline'` until TV-44 lands, then `'unsafe-inline'` goes.
   - Keyboard: the extension contributes no-op `when: activeWebviewPanelId == …` keybindings for Ctrl+K and Ctrl+B, not
     a second key map. Zoom is VS Code's own.
   - State: `getState` and `setState` rather than `retainContextWhenHidden`.
   - Drops: copy in from the dropped bytes (a core entry point that attaches bytes is a contract change, so
     plan-first), with an Explorer context-menu command, "Attach to vault item…", for linking a file in place.
   - The vault view can join SessionsAI's activity bar container (`contributes.views` under `claudeSessions`).
8. **SA, pending SA-428:** the items beside sessions (section 5): the item chip on sidebar rows and in the transcript
   header, the latest `HANDOFF` in Session details, "Start a worker on this item", and the item a running agent claimed.
9. **SA:** packaging checks (`npx vsce ls`, `.vscodeignore`), third-party notices (4.9), and the listing's `git`
   requirement and Jira statement (4.10).
10. **Last, SA and TV:** generic role templates, the protocol and the plugin or setup command (option 4), so the
    workflow reaches anyone who installs SessionsAI (4.11). Planned build work, no longer a question.

### Proposed TV items

- **TV-40** (filed, plan-first): bundle the MCP server and CLI into CommonJS without the version shim. Item 1 of the
  first version of this note.
- **TV-41** (filed, light): correct the desktop single-instance lock comment (`createFileExclusive` ended the shared
  key; only `index.lock` contention remains, section 2.7). Item 5 of the first version.
- **TV-43** (filed, light): stop a drop with no file path from linking the app's launch folder (`attachPaths` resolves
  `''` to the working folder). A desktop bug today.
- **TV-44** (filed): load the editor's base styles from `index.css` (tiptap `injectCSS: false`) so the renderer's CSP
  can drop `'unsafe-inline'`.
- **TV-45** (filed): open every link in the item view through `openTarget`'s scheme allowlist, and stop a handled
  click from also reaching the host.
- **Embed target:** move `VaultService` into a host-neutral module, add the embed build, its CI job and smoke test, and
  the tagging rule (step 3 above). Filed as TV-48, with children TV-40, TV-49, TV-50, TV-51 and TV-52 (4.1). It
  replaces the first version's item 2, `apps/vscode`, which was
  option 2's companion.
- **`packages/ui` extraction** (the renderer and `src/shared` into a shared workspace): optional, +1 PR, a
  maintainability choice and not a need. The webview spike built the renderer in place with
  `--tsconfig=apps/desktop/tsconfig.web.json`. This is the first version's item 3, narrowed.
- **Let a second launch of the desktop app open an item by key:** not filed, only for option 3. Item 4 of the first
  version.
- **Theme class, attach-from-bytes and state across hides:** renderer changes for the webview (theme as a class set by
  the host; a core entry point that attaches bytes, plan-first; `getState`/`setState`). Not filed; they belong with
  step 7 and wait for SA-428.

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

Still open:

- **Node 20.** Whether the core and the server run on the Node of the oldest VS Code SessionsAI supports (1.90). The
  bundle targets Node 20 and a scan found no newer API, but the run was refused by the permission check. SA-426, not
  done yet.
- **VS Code 1.90 and `contributes.mcpServerDefinitionProviders`.** 1.90's source ignores contribution keys it has no
  point for, so it most likely activates the extension. Not run. SA-426, not done yet. It matters only if SessionsAI
  also registers the server for VS Code's chat.
- **`--resume` with `--mcp-config`:** inferred (the flag belongs to the process), not tested.
- **A held update on Windows:** whether a vault server started from `Code.exe` by a long-lived Claude session blocks a
  VS Code update. Untested.
- **The board's drag and drop (dnd-kit) in a webview,** and the no-op `when` keybindings for Ctrl+K and Ctrl+B: neither
  was tried.
- **A plugin's stdio server** pointing at a file inside the plugin (`${CLAUDE_PLUGIN_ROOT}`), for option 4. Not tried.

## 8. Questions for the user

All five questions from the first version are answered (user, in chat, 2026-12-09), and the TV-7 decision is recorded.

1. **One `.vsix` or two?** Answered: **option 1, one extension, with a copied build.** The choice waited for the two
   spikes, and was made after the TV orchestrator's opinion (section 6).
2. **Should the personal vault come along?** Answered: **agent vault only.** A VS Code vault UI opens the agent vault
   only (4.7).
3. **Does the desktop app stay?** Answered: **it stays,** for the personal vault and as a fallback for the agent vault.
4. **Who is the workflow for?** Answered: **anyone who installs SessionsAI.** Generic role templates and the plugin or
   setup command are planned build work (4.11, last step of the build order).
5. **Jira and the Claude API key in VS Code?** Answered: **Jira only.** The Jira push comes into the VS Code UI with
   credentials in `SecretStorage`. Draft-from-a-sentence, which needs the Anthropic API key, stays desktop-only (4.10).

**TV-7, read-only review mode:** answered as "both editable". No read-only mode for now, both UIs stay editable, and
TV-7 stays on hold in TV.

**Open:** where the vault UI in VS Code comes from: the vault's React renderer (proven in a webview by the webview
spike), views written in SessionsAI's own webview style (plain TypeScript and HTML with codicons and markdown-it, no
React), or a hybrid. SA-428 investigates it. Steps 7 and 8 of the build order wait for it.
