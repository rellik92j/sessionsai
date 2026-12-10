# Bringing the agent vault into SessionsAI

Investigation for SA-420 (epic SA-419): can the vault (the task store the agents work from, and the desktop app over
it) live inside VS Code beside SessionsAI, as one extension, as a companion extension, or some other way, so that the
agent workflow is packaged with SessionsAI? This note describes the vault from its code, compares the options, and
ends with a recommendation, a proposed build order and the questions only the user can answer.

**Read against:** the todo-vault repo at commit `8ee3d14` (version 0.9.0), SessionsAI 0.6.100, Claude Code 2.1.340,
Node 24.18, Windows 11, on 2026-12-09. The todo-vault repo was only read. Its sources were bundled with esbuild into
a temp folder outside both repos for the size and start-up checks in section 3. Nothing was built, installed or
changed in that repo. Paths below are relative to the todo-vault repo unless they start with `src/` (SessionsAI).

## 1. Summary

- **Every option is feasible.** The vault's core library bundles into a CommonJS file the way SessionsAI builds
  (`esbuild --platform=node --format=cjs`) with no change. The MCP server bundles too, and answered `initialize`,
  `tools/list` (36 tools) and `vault_ready` over stdio from the bundle, after one shim for how it reads its own version
  (section 3.2). The React UI bundles with esbuild for a browser target with no change. Its only link to Electron is
  one object, `window.vault` (64 methods), which a webview message bridge can stand in for.
- **The MCP server is the part that needs real testing.** A VS Code extension can register an MCP server with
  `vscode.lm.registerMcpServerDefinitionProvider` (VS Code 1.101 or later), but that reaches VS Code's own chat, not
  Claude Code. Claude Code sessions get the server from the user's own MCP config, or, for the sessions SessionsAI
  starts itself, from a `--mcp-config` argument SessionsAI could add. How that argument and the existing `agent-vault`
  entry in the user's config interact is untested (section 4.6).
- **Recommendation: option 2, a companion extension built in the todo-vault repo** (`apps/vscode`, beside
  `apps/desktop`), which reuses the core and the React UI from the same workspace with no publishing step. SessionsAI
  adds an optional integration through the companion's exported API: the vault item beside a session, a worker
  started from an item, and the vault MCP server passed to the sessions it starts. The companion lists SessionsAI in
  its `extensionPack`, so installing it brings both. Each repo keeps its own releases. Option 1 (one extension) is the
  alternative if the user wants a single `.vsix` and accepts SessionsAI's releases carrying the vault UI (section 6).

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
- **Preload** (`src/preload/index.ts`). A sandboxed CommonJS script that exposes one object, `window.vault`, through
  `contextBridge`. Each method is an `ipcRenderer.invoke` on a named channel, plus two event subscriptions. The one
  thing it does itself is `webUtils.getPathForFile`, to learn the real path of a file dropped on the window.
- **Renderer** (`src/renderer`). React, with no Node (`contextIsolation`, `sandbox`, `nodeIntegration: false`) and a
  strict CSP. Views: board, backlog table, agenda, calendar, item detail with a tiptap editor, history, scratch pad,
  trash, Jira settings, mapping and push, command palette. It works from one snapshot of the whole vault (projects,
  up to 500 items, scratch notes, git status, trash count), and every write answers with a fresh snapshot that
  replaces it.

### 2.4 What the renderer needs from main

The surface is the `VaultApi` interface in `src/shared/api.ts`. Every call returns `{ ok, value }` or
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
| `webUtils.getPathForFile` | No equivalent in a webview. How a file dropped on a webview arrives (if at all) is untested |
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
vault. A shipped build should not need that shim: the version should be injected at build time (proposed TV item 1).

### 3.3 The React UI with esbuild

`esbuild src/renderer/src/main.tsx --bundle --format=iife --jsx=automatic --minify` built with no errors: 897 KB of
JavaScript and 38 KB of CSS (278 KB and 7.5 KB gzipped). The current Vite build is 2.07 MB of JavaScript (420 KB
gzipped). So the UI needs no Node and no Vite. It was not run: whether it renders in a webview, under a webview's CSP,
with `window.vault` replaced, is the second spike in section 6's build order.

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
the unknown `contributes.mcpServerDefinitionProviders` point was not checked.

## 4. The options

### 4.1 Option 1: one extension

The vault core is bundled into SessionsAI. The vault UI runs in a SessionsAI webview panel, with `window.vault`
replaced by a message bridge to a port of `VaultService` in the extension host. The MCP server ships in the `.vsix`
as its own file.

- **Reuses:** the core as-is; `VaultService` with Electron removed; the React UI as-is behind a `window.vault` shim;
  the `VaultApi` types; the MCP server, once its version is injected.
- **Rewrites:** `src/main/index.ts`'s handlers against the VS Code APIs in section 2.4 (about 60 channels, mostly
  one-line forwards); the preload as a webview-side bridge; secrets onto `SecretStorage`; the theme onto VS Code's
  theme variables; file drop (unknown, see 2.4); the desktop's Playwright e2e scenarios onto SessionsAI's e2e harness.
- **Where the code lives:** SessionsAI needs the vault's sources at build time and in CI, from a clean checkout. The
  todo-vault packages are not on npm, and npm cannot install a subfolder of a git repo, so either the todo-vault repo
  publishes `todo-vault` (and a built UI package) to npm or GitHub Packages, or SessionsAI vendors a built copy, or
  the code moves into SessionsAI. The first keeps one source of truth; the last forks it.
- **Size:** about +600 KB to the `.vsix` (minified MCP server 180 KB, minified UI 285 KB, core in the extension host
  135 KB, all gzipped), so from 621 KB (0.6.100) to about 1.2 MB. Loading the core lazily from its own `dist/` file on
  first use would keep the 1.5 MB `dist/extension.js` from growing for users who never open a vault.
- **Effort:** about 12 to 16 PRs. TV: inject the version, publish the core and a UI build (2 to 3). TV or SA: move the
  renderer's Electron-only bits behind `VaultApi` (2 to 3). SA: extension-host vault service and bridge (2 to 3), panel,
  CSP and theme (1 to 2), MCP wiring (1 to 2), packaging checks (1), e2e (2 to 3).

### 4.2 Option 2: a companion extension

A second extension, "Vault for SessionsAI" or similar, with its own `.vsix`. It is built in the todo-vault repo as a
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
  the integration (2 to 3, section 5).

### 4.3 Option 3: keep the desktop app, integrate lightly

The app stays the vault's UI. SessionsAI learns to read the vault and to point at the app.

- **Reuses:** everything in the todo-vault repo as it is.
- **Adds in SA:** a read path to the vault, either the core bundled read-only (135 KB gzipped) or the vault CLI run as
  a child process (`vault show`, `vault list`, `vault ready` exist), which needs the clone; a session's item shown
  beside it; "start a worker on this item".
- **Opening an item in the app:** the app has no URL protocol handler and ignores its command line, and its
  `second-instance` handler only focuses the window. "Open SA-420 in the vault app" needs a TV change: read a key from
  the second launch's arguments (`second-instance` receives them) and select that item (proposed TV item 4).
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
config entry.

Rejected: serving the desktop renderer to VS Code's Simple Browser from a local HTTP server. It would need an HTTP
API with authentication over the vault, which is what the MCP server's comment warns against, and gives nothing a
webview does not.

### 4.6 The MCP server's lifecycle under each option

Today each Claude session starts its own server from the user's MCP config (section 2.5). That stays true in every
option: stdio servers are per client, and nothing here makes a shared one.

| | Options 1 and 2 | Option 3 |
|---|---|---|
| Who starts it | Claude Code, per session, as now. For sessions SessionsAI starts: from a `--mcp-config` it adds (option 5). For VS Code's chat: VS Code, through the extension's `McpServerDefinitionProvider` (1.101+). | Claude Code, from the user's config, as now. |
| What runs | The server file shipped in the `.vsix`, with `process.execPath` (VS Code's Node, which may also need `ELECTRON_RUN_AS_NODE=1`: untested) or `node` on PATH | The clone's `dist/mcp-server.js` |
| Several sessions at once | One process each, as now (section 2.7) | Same |
| The existing `agent-vault` config entry | Keep it for sessions started outside SessionsAI. Its path points into the clone. The `.vsix` path changes with each version, so it cannot replace that entry, unless the extension copies the server to a fixed path in its global storage on each update. What Claude Code does when `--mcp-config` and the user's config both name `agent-vault` is untested. | Unchanged |
| Server version | Moves with the extension's version, so an extension update is a server update at the next session | Moves with the clone, as now |

### 4.7 The personal vault

The app and the server already take any vault folder, so a VS Code UI could open the personal vault as easily as the
agent vault. Options 1 and 2 would want a setting for which folder(s) to open; the MCP server would be registered for
the agent vault only, unless the user wants their personal vault reachable from VS Code's chat too. Under option 3
nothing changes. Whether the personal vault comes along, and whether the desktop app stays on for it, is a question
for the user (section 8). Until it is answered, the recommendation assumes the desktop app stays.

### 4.8 Versioning and release ownership

- **Option 1:** the vault UI ships in SessionsAI's releases, so the release-manager ships vault changes, and a TV fix
  reaches users only at SessionsAI's next release. SessionsAI pins a version of the published core and UI, and TV
  must publish before SA can update.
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
- the draft-from-a-sentence feature sends text to the Anthropic API with the user's own key; the listing should say
  so, and the feature could stay desktop-only;
- an `extensionPack` member must itself be on the Marketplace.

### 4.11 The role files and `PROTOCOL.md`

| | Options 1 and 2 | Option 3 |
|---|---|---|
| `PROTOCOL.md` | Stays in the vault folder. The extension can print it into sessions it starts (`--append-system-prompt`) instead of a hook, or the MCP server can serve it as a resource. | Unchanged |
| Role files and skills | Stay repo-specific and gitignored for SA and TV. For a new user: a "Set up the agent workflow in this folder" command that writes generic role files from templates, or option 4's plugin. | Unchanged |
| Hooks | Usage check and protocol print move into SessionsAI where they apply to sessions it starts; `vault-server-status` is no longer needed once the server ships in the `.vsix`. | Unchanged |

Shipping "the workflow" to someone who installs SessionsAI means generic templates of today's roles, without SA's
and TV's paths. That is a product decision as much as a build item (section 8).

### 4.12 Side by side

| | 1. One extension | 2. Companion | 3. Desktop app stays |
|---|---|---|---|
| Vault UI in VS Code | Yes | Yes | No |
| Packaged with SessionsAI | One `.vsix` | Two, installed together by `extensionPack` | No |
| SessionsAI `.vsix` | About 1.2 MB | About 625 KB (unchanged) | 625 to 760 KB |
| Vault code consumed by | Publishing or vendoring | Workspace sibling | CLI or bundled core |
| Releases of the vault UI | SessionsAI's (release-manager) | TV's | TV's |
| MCP server from the extension | Yes | Yes | No |
| Effort | 12 to 16 PRs | 11 to 15 PRs | 4 to 7 PRs |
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

## 6. Recommendation

**Option 2, with option 5 inside it and option 4 later.**

1. The companion lives in the todo-vault repo as `apps/vscode`. It reuses the core and the React UI from the same
   workspace, needs no npm publishing, keeps the vault's releases with TV, and keeps SessionsAI's `.vsix` and its
   Marketplace users unaffected.
2. The companion's `extensionPack` names SessionsAI, so one install gives both, which is the "packaged together" the
   epic asks for. Inside VS Code the workflow is contained: items, sessions, workers and the MCP server, in one
   window.
3. SessionsAI's side is optional and small: read the companion's API, show items beside sessions, start workers,
   pass the bundled MCP server to the sessions it starts.
4. The desktop app stays, for the personal vault and as a fallback, until the user decides otherwise.

Choose option 1 instead if a single `.vsix` matters more than release ownership. Its code is the same as option 2's
vault half. The only differences are where it is built and who releases it, so starting with option 2 does not close
the door on option 1.

### Proposed order of build items

The orchestrator files these under SA-419 (SA items) or proposes them to TV (TV items) once the user picks.

1. **Spike, SA:** start a Claude Code session with `--mcp-config` naming a bundled vault server while `~/.claude.json`
   also names `agent-vault`. Record which one the session gets, whether `process.execPath` with
   `ELECTRON_RUN_AS_NODE=1` runs it, and whether Copilot CLI has an equivalent flag. Throwaway vault only.
2. **Spike, TV:** run the React UI in a VS Code webview panel with a `window.vault` shim over `postMessage`, under a
   webview CSP, with VS Code's theme. Record what breaks (drops, dialogs, focus, keyboard shortcuts).
3. **TV item 1:** inject the version at build time so the core and server bundle into CommonJS without the shim, and
   add a bundled `mcp-server.cjs` build target.
4. **TV:** `apps/vscode` scaffold: extension host `VaultService` port, bridge, panel, vault folder setting.
5. **TV:** MCP server shipped in the companion `.vsix`; `McpServerDefinitionProvider` behind a 1.101 check;
   `mcpServer()` in the API.
6. **TV:** exported API v1 (`itemsFor`, `getItem`, `onDidChange`, `openItem`, `mcpServer`).
7. **SA:** read the companion's API; the item chip on sidebar rows and in the transcript header.
8. **SA:** pass the companion's MCP server to the sessions SessionsAI starts (option 5).
9. **SA:** "Start a worker on this item" (`sessionsai.*` command with an item key and a role), and the companion's
   button that calls it.
10. **TV:** packaging, `extensionPack`, a Marketplace publish workflow, and VS Code e2e scenarios for the companion.
11. **Later, after the user decides how the workflow ships:** generic role templates and the plugin or setup command
    (option 4).

### Proposed TV items (not filed)

1. Read the package version at build time rather than through `createRequire(import.meta.url)("../package.json")`, so
   the core and the MCP server bundle into CommonJS (section 3.2).
2. Add `apps/vscode`, the companion extension, with the steps in the build order above.
3. Abstract the renderer's Electron-only calls (`pathsForFiles`, theme, zoom, version) so the same renderer runs in
   Electron and in a webview.
4. Let a second launch of the desktop app open an item by key (`second-instance` arguments), for option 3 or as a
   fallback.
5. Update the comment on the desktop app's single-instance lock: since `createFileExclusive`, two processes no longer
   share a key; only the `index.lock` contention remains (section 2.7).

## 7. Open checks

Nothing in this note was run in a VS Code window. Still to find out, in the spikes above:

- what Claude Code does with `--mcp-config` and a same-named server in the user's config;
- whether VS Code's own Node (`process.execPath`) runs the server for Claude Code, and with which env;
- whether the React UI renders and keeps its keyboard shortcuts in a webview, and how a dropped file arrives;
- whether VS Code before 1.101 accepts a manifest with `contributes.mcpServerDefinitionProviders`;
- whether the core runs on the Node of the oldest VS Code SessionsAI supports (1.90); the bundle targets Node 20,
  and the check ran on Node 24;
- whether a companion can add a view to SessionsAI's activity bar container.

## 8. Questions for the user

1. **One `.vsix` or two?** Option 2 (two, installed together, each repo releasing its own) or option 1 (one, released
   by SessionsAI's release-manager)?
2. **Should the personal vault come along?** Open it from VS Code too, or keep it in the desktop app only?
3. **Does the desktop app stay?** Kept for the personal vault, kept as a fallback, or retired once the VS Code UI
   covers it?
4. **Who is the workflow for?** Only this machine's SA and TV work (keep role files local), or anyone who installs
   SessionsAI (generic role templates, shipped as a plugin or a setup command)?
5. **Jira and the Claude API key in VS Code?** Bring the Jira push and the draft-from-a-sentence feature into the VS
   Code UI, or leave them desktop-only?
