# The vault MCP server in the sessions SessionsAI starts: spike results

The MCP spike from `vault-integration.md` (section 6, build order step 1, and section 7), for SA-423 under epic SA-419.
Every option there that ships the vault's MCP server inside a `.vsix` depends on SessionsAI handing that server to the
`claude` processes it starts (option 5). This note records what happens when that meets the `agent-vault` entry already
in the user's Claude Code config, which executable can run the bundled server, and the two version questions around it.
It does not change `vault-integration.md`; a later item folds these results in.

**Run with:** Claude Code 2.1.340, GitHub Copilot CLI 1.0.123, VS Code 1.149.1 (Electron 43.8.13, Node 24.22.3),
Node 24.18 on PATH, Windows 11, on 2026-12-09. The vault server and core were bundled from the todo-vault repo at
commit `8ee3d14` (0.9.0), which was only read.

## 1. Results

| # | Check | Result |
|---|---|---|
| 1 | `--mcp-config` names `agent-vault` while the user's config also does | The `--mcp-config` entry wins, whole. The session gets one `agent-vault` server, the bundled one, and the user's is never started. The same holds against a local-scope and a project-scope (`.mcp.json`) `agent-vault`. No error, no warning, no renamed prefix. |
| | ... under another name (`sessionsai-vault`) | Both servers start: 72 vault tools under two prefixes, `mcp__agent-vault__*` (the user's) and `mcp__sessionsai-vault__*` (the bundled one). |
| | ... with `--strict-mcp-config` | Only the `--mcp-config` server starts, under either name. Every other MCP server the user has is dropped too: plugins and claude.ai connectors included. |
| 2 | VS Code's executable, `ELECTRON_RUN_AS_NODE=1` | Runs the bundled server. Also when Claude Code starts it from an `--mcp-config` whose `command` is `Code.exe`. |
| | `node` on PATH | Runs it. |
| 3 | The bundle on Node 20 | **Not run.** A Node 20 binary was downloaded and checksum-verified, but this session's permission check refused to run a downloaded executable. A scan of the bundle found no API newer than Node 20 (section 5). |
| 4 | Copilot CLI, one run's MCP server | Yes: `--additional-mcp-config <json>` or `@<file>`. On a name clash, it wins over the user and workspace config. |
| 5 | VS Code 1.90 and `contributes.mcpServerDefinitionProviders` | **Not run**, for the same reason as check 3. VS Code 1.90's source reads only the contribution points it has registered and does not validate `contributes` keys (section 7). |

## 2. Setup

All of it lived in one temp folder outside both repos and was deleted afterwards.

- **The server.** `packages/core/src/mcp-server.ts` bundled with SessionsAI's esbuild into one CommonJS file:
  `--bundle --platform=node --format=cjs --target=node20`, with the version shim from `vault-integration.md` section
  3.2 (`--define:import.meta.url=__url`, a banner setting `__url` from `__filename`, and a `package.json` one folder
  above the bundle). 1.2 MB unminified.
- **Throwaway vaults.** Two, made with the bundled core (`Vault.init`, `createProject`, `createItem`): one with project
  `SPIKE`, one with project `PROJB`. The real agent vault has neither key, so a `vault_list_projects` answer shows which
  server replied: `SPIKE` or `PROJB` for a bundled one, the real project keys for the user's.
- **Sessions.** `claude -p` with `--model haiku`, `--no-session-persistence`, `--output-format stream-json --verbose`
  and `--debug-file`, each in its own empty temp folder (one exception, case c7 below). The prompt asked the model to
  call `vault_list_projects` on every server that offers it, and `--allowedTools` allowed only
  `mcp__agent-vault__vault_list_projects` and `mcp__sessionsai-vault__vault_list_projects`. So the user's server, which
  points at the real vault, could only be read. Every session cost under $0.01.
- **Evidence per session.** The `system/init` event's `mcp_servers`, the vault tools it lists, each tool call and its
  result, and the debug log's `MCP server "<name>": Starting connection` lines, which show which servers were started
  at all.
- Nothing edited `~/.claude.json` or any settings file. `claude mcp get agent-vault` (read only) confirmed the user
  entry: user scope, `command: node`, `VAULT_DIR` and `VAULT_GIT=1` in `env`.

The `--mcp-config` file had this shape (paths shortened):

```json
{"mcpServers":{"agent-vault":{"type":"stdio","command":"node","args":["<temp>/server/dist/mcp-server.cjs"],"env":{"VAULT_DIR":"<temp>/vault"}}}}
```

## 3. Check 1: which server a session gets

| Case | Flags | `mcp_servers` in `system/init` | `vault_list_projects` answered | Vault servers started |
|---|---|---|---|---|
| c0 | none (baseline, user entry only) | `agent-vault` `source: user` | the real project keys | 1 |
| c1 | `--mcp-config` naming `agent-vault` | `agent-vault` `source: dynamic` | `SPIKE` | 1 |
| c2 | `--mcp-config` naming `sessionsai-vault` | `agent-vault` `source: user`, `sessionsai-vault` `source: dynamic` | `mcp__agent-vault__…`: real keys; `mcp__sessionsai-vault__…`: `SPIKE` | 2 |
| c3 | `--strict-mcp-config`, `agent-vault` | `agent-vault` `source: dynamic` | `SPIKE` | 1, and no other server of any kind |
| c4 | `--strict-mcp-config`, `sessionsai-vault` | `sessionsai-vault` `source: dynamic` | `SPIKE` | 1, and no other server of any kind |
| c5 | none; the folder's `.mcp.json` names `agent-vault` (vault `PROJB`) | `agent-vault` `source: project` | `PROJB` | 1 |
| c6 | `.mcp.json` as c5, plus `--mcp-config` naming `agent-vault` | `agent-vault` `source: dynamic` | `SPIKE` | 1 |
| c7 | a folder with a local-scope `agent-vault`, plus `--mcp-config` naming `agent-vault` | `agent-vault` `source: dynamic` | `SPIKE` | 1 |
| c8 | `--strict-mcp-config`, inline JSON naming `sessionsai-vault` with `command` set to VS Code's executable | `sessionsai-vault` `source: dynamic` | `SPIKE` | 1 |

A `system/init` entry has this shape:

```json
{"name":"agent-vault","status":"connected","source":"dynamic"}
```

What the cases show:

- **Same name: `--mcp-config` replaces the configured entry, in every scope tried.** In c1, c6 and c7 the debug log has
  one `Starting connection` line for `agent-vault`, and the server's own start-up line names the throwaway vault. The
  user's server is not started, so there is no second process and no warning. Claude Code's MCP docs rank local,
  project and user scope (local first) but do not place `--mcp-config` in that order; these runs put it above all
  three.
- **Nothing is merged.** The user's entry sets `VAULT_GIT=1`; the `--mcp-config` entry in c1 did not. Asked to quote
  the server's instructions, a c1-style session got the paragraph the server writes when it starts without git
  ("This server was started without git (VAULT_GIT is not set to 1)…"). So an `--mcp-config` entry must carry every
  variable the server needs, as the docs say of scopes ("fields are not merged").
- **Another name: two servers, two prefixes.** Both connect, and the model is offered 36 tools under each prefix. If
  both pointed at the same vault, that is two processes writing one vault from one session (`vault-integration.md`
  section 2.7), and `PROTOCOL.md` and the role files name only `mcp__agent-vault__*`.
- **`--strict-mcp-config` drops everything else.** In c3, c4 and c8, `system/init` lists the vault server and nothing
  else, and in c3 and c4 the debug log starts only that one. In c1 the same list also has the installed plugins'
  servers (`source: plugin`) and the claude.ai connectors (`source: claudeai`).
- c7 ran in a SessionsAI worktree, because a local-scope entry can only be made by editing `~/.claude.json`, which this
  spike was not allowed to do. The user's local-scope `agent-vault` there points at the real vault; the session read
  `SPIKE`, from the bundled server.
- c5 shows that `claude -p` loads a folder's `.mcp.json` with no approval prompt. That is the print-mode behaviour, not
  something SessionsAI's Chat here relies on.
- In all of these the vault tools are deferred: the model found them with `ToolSearch` before calling them, the same
  as for the user's own server in c0.

c8 passed `--mcp-config` as one inline JSON argument, with spaces in its paths, from Node's `spawn` with no shell, the
way Chat here starts `claude.exe`. It arrived intact.

## 4. Check 2: which executable runs the server

A small stdio client started the bundled server, sent `initialize`, `tools/list` and two calls, and printed the
answers. With `node` on PATH (24.18) and with VS Code's `Code.exe` under `ELECTRON_RUN_AS_NODE=1` (Node 24.22.3 inside
Electron 43.8.13), it answered the same: server `todo-vault-mcp-server` 0.9.0, 36 tools, and `SPIKE` from
`vault_list_projects` and `vault_ready`. c8 above did the same through Claude Code. `Code.exe` was run straight from the
shell; no window opened.

Two things seen with `Code.exe`:

- It writes one Crashpad line to stderr at start (`registration_protocol_win.cc ... CreateFile: The system cannot find
  the file specified`). Claude Code logs a server's stderr at `ERROR` level in its debug log, so that line shows up
  there. It is harmless.
- `ELECTRON_RUN_AS_NODE=1` has to be in the server's `env`. Without it `Code.exe` starts the editor, which was not
  tried here. Whether it would reach the server anyway, through the extension host's environment and then Claude
  Code's, was not checked, so the entry should name it.

SessionsAI already runs a Node script this way: the e2e stand-in for `claude` is started with `process.execPath` and
`ELECTRON_RUN_AS_NODE: '1'` (`src/transcriptPanel.ts`).

## 5. Check 3: Node 20

VS Code 1.90, the oldest version SessionsAI supports (`engines.vscode` `^1.90.0`), ships Electron 29 with Node 20.9.0
(its release notes). VS Code 1.101, the first with `registerMcpServerDefinitionProvider`, ships Node 22.15.1.

The official `node-v20.20.2-win-x64.zip` was downloaded into the temp folder and matched the SHA-256 in `SHASUMS256.txt`,
but the session's permission check refused to run it, so the bundle never ran on Node 20. What was checked instead:

- esbuild built the bundle for `--target=node20` with no warning, so no syntax was left that Node 20 cannot parse.
- A text scan of the bundle found none of the Node 21+ or ES2024+ APIs it looked for: `fs.glob`,
  `process.getBuiltinModule`, `Array.fromAsync`, `Promise.withResolvers`, `Object.groupBy`/`Map.groupBy`, the new `Set`
  methods (the `.union(` hits are zod's), `import.meta.dirname`, `util.styleText`, `URL.parse`, iterator helpers,
  `RegExp.escape`, `process.loadEnvFile`. It does use `structuredClone` (Node 17).
- The bundled dependencies' own floors: `@modelcontextprotocol/sdk` `>=18`, `yaml` `>= 14.6`; `zod` and `ajv` state
  none.
- The todo-vault packages declare `node >=22`, but their comments give the reason as the test scripts' globs, not the
  runtime code.

A scan is not a run. To run it: put a Node 20 binary in a temp folder, then start the bundled server with it through a
stdio client (`initialize`, `tools/list`, a `vault_ready` call on a throwaway vault), and `require` the bundled core to
`Vault.init` a vault and create an item.

## 6. Check 4: Copilot CLI

From `copilot --help` and `copilot help mcp` (1.0.123), not run in a session:

- `--additional-mcp-config <json>`: "Additional MCP servers configuration as JSON string or file path (prefix with @)
  (can be used multiple times; augments config from ~/.copilot/mcp-config.json for this session)."
- On a name clash: "When several sources define the same server name, the later one wins: user config, workspace
  files, plugins, then --additional-mcp-config." So it behaves like Claude Code's `--mcp-config` under the same name.
- There is no `--strict-mcp-config` equivalent. One run can turn servers off by name (`--disable-mcp-server <name>`) or
  drop the built-in ones (`--disable-builtin-mcps`).
- Local servers take `type` `"local"` or `"stdio"`, with `command`, `args`, `env` and `cwd`, under a top-level
  `mcpServers`, the same shape as Claude Code's.

SessionsAI may start Copilot CLI through npm's `.cmd` shim with a shell (`shims: 'shell'` in `src/copilotChat.ts`),
which is safe today only because it passes fixed flags and sends the message on stdin. A JSON argument would give
cmd.exe something to rewrite, so the `@<file>` form is the one to use there.

## 7. Check 5: VS Code 1.90 and `contributes.mcpServerDefinitionProviders`

Not run: it needs a downloaded VS Code 1.90 started once, which the same permission check would refuse. From VS Code
1.90's source (tag `1.90.0`):

- `AbstractExtensionService._doHandleExtensionPoints` loops over the registered extension points
  (`ExtensionsRegistry.getExtensionPoints()`) and hands each one the extensions whose `contributes` has its name. An
  extension's own keys are only read to mark which registered points to refresh, so a key no registered point has is
  never read.
- `validateExtensionManifest` (`src/vs/platform/extensions/common/extensionValidator.ts`) checks `publisher`, `name`,
  `version`, `engines`, `engines.vscode`, `extensionDependencies`, `activationEvents`, `extensionKind`, `main` and
  `browser`. It does not look at `contributes`.
- Activation depends on `activationEvents` (and those VS Code derives from contributions it knows), not on
  `contributes`.

So 1.90 most likely activates such an extension and ignores the key. The run that would settle it: a throwaway
extension whose `package.json` has `engines.vscode` `^1.90.0`, an `onStartupFinished` activation event,
`contributes.mcpServerDefinitionProviders` with one id, and an `activate` that writes a marker file; start the
downloaded 1.90 once with a temp `--user-data-dir`, a temp `--extensions-dir` and `--extensionDevelopmentPath` on that
folder, with `VSCODE_*` and `ELECTRON_*` variables removed (as `e2e.md` isolates its windows), and check for the marker
and for a manifest warning in the extension host log.

## 8. What this means for the options

**Option 5 (SessionsAI passes the server to the sessions it starts):**

- **Name: `agent-vault`.** Under that name the bundled server replaces the user's entry for that session, in any scope,
  with no second process and no warning. Tool names stay `mcp__agent-vault__*`, which is what `PROTOCOL.md`, the role
  files and any permission rules name. Another name (`sessionsai-vault`) gives the model two copies of every vault tool
  under two prefixes, and two server processes, which only helps if the two point at different vaults.
- **The entry must be complete.** Nothing from the user's entry is merged in, so SessionsAI passes `VAULT_DIR` (the
  vault folder from its own setting or the companion's API) and `VAULT_GIT=1`, and, with VS Code's executable,
  `ELECTRON_RUN_AS_NODE=1`.
- **Replacing is silent.** A user whose `agent-vault` points at another vault, or at a newer server in their clone,
  gets SessionsAI's in sessions SessionsAI starts, and nothing says so. So the injection wants a setting to turn it off,
  and the session's details could say which vault server it was given.
- **No `--strict-mcp-config`.** The same name already removes the duplicate, and strict mode would also take away every
  other server the user has: plugins, claude.ai connectors, other user and project servers.
- **How to pass it.** Chat here starts `claude.exe` without a shell, so an inline JSON argument works (c8). The terminal
  commands type a command line into the user's shell, where quoting JSON differs between PowerShell, cmd and bash, so
  there SessionsAI should write the config to a file (say in its global storage) and pass the file's path. The flag
  belongs to the process: every `claude` SessionsAI starts, including a resumed session, needs it again (inferred from
  the flag, not tested with `--resume`).
- **Copilot CLI:** the same, with `--additional-mcp-config @<file>` under `agent-vault`.

**Which Node:** VS Code's own executable (`process.execPath` with `ELECTRON_RUN_AS_NODE=1`). It ran the server, is
always there, and is what SessionsAI's e2e stand-in already uses; `node` on PATH also works but is not on every
machine. Two things stay open:

- Node 20, if SessionsAI keeps `^1.90.0`: run check 3 first, or start the server only where `process.versions.node`
  is 22 or later and fall back to `node` on PATH otherwise.
- Untested: on Windows a running `Code.exe` cannot be replaced, so a vault server started from it by a long-lived
  Claude session might hold up a VS Code update until that session ends.

**Options 1 and 2:** nothing here changes the recommendation in `vault-integration.md`. The extension that ships the
server (SessionsAI in option 1, the companion in option 2) builds the entry: the server's path inside the installed
extension, `process.execPath`, and the env above; SessionsAI passes it under `agent-vault`. In option 2 that is the
companion's `mcpServer()`. Because the `.vsix` path changes with each version, the entry is built when each session
starts, never stored in the user's config. Registering the server for VS Code's own chat
(`registerMcpServerDefinitionProvider`) is separate and needs 1.101; whether 1.90 to 1.100 accepts the manifest key is
check 5, still to run.
