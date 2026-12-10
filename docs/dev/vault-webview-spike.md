# Spike: the vault's React UI in a VS Code webview

Second spike from [`vault-integration.md`](vault-integration.md) (section 6, build order step 2, and section 7), for
SA-424 under epic SA-419. Question: does the desktop app's renderer run in a VS Code webview with `window.vault`
replaced by a `postMessage` bridge, and what breaks? This note records what was run and what it showed. It does not
change the recommendation in `vault-integration.md`; a later item folds both spikes into that note.

**Run against:** VS Code 1.150.0 (Electron 43.8.13, Chromium 150), Windows 11, on 2026-12-09. The todo-vault repo at
commit `8ee3d14` (version 0.9.0), with `packages/core/dist` built from that commit. SessionsAI from `dev` (0.6.100),
loaded beside the spike for check 7 only.

## 1. Summary

- **It works.** The board, the backlog table, the item detail with its tiptap editor and the scratch pad all render
  in a webview panel, and every write tried (create an item, edit a description, add a comment, add a scratch note,
  turn on history, attach through a dialog) reached the vault on disk through the bridge. A file written by another
  process showed up in the panel within about 0.6 s, pushed through `onChanged`.
- **The host side is the desktop's own `VaultService`, bundled unchanged.** It has no Electron import. The extension
  host only adds a handler map like `src/main/index.ts`'s, about 200 lines, and the webview side is a shim of about 50
  lines (not counting the spike's probes).
- **What breaks, in order of cost:** the theme (the UI follows the OS, not VS Code); keyboard shortcuts that VS Code
  also binds (Ctrl+K, Ctrl+B, Ctrl+W, zoom); file drops (no paths, and no drops from VS Code's Explorer at all); links
  in descriptions (opened twice); the panel's state, lost each time its tab is hidden; tiptap's injected stylesheet
  (needs `'unsafe-inline'`). Each has a small fix, listed in section 5 as proposed TV items.
- **A second extension can put its view in SessionsAI's activity bar container.** Tried, and it works (check 7).
- **Found on the way:** a drop that yields no path adds a `folder` link to the host process's working folder. The
  desktop app can hit the same path (section 4.5).

## 2. Method

A throwaway extension in a temp folder outside both repos, deleted afterwards. Nothing from it is committed, and the
todo-vault repo was only read.

- **Webview side.** The renderer bundled with SessionsAI's esbuild 0.28:
  `esbuild apps/desktop/src/renderer/src/main.tsx --bundle --format=iife --jsx=automatic --minify
  --tsconfig=apps/desktop/tsconfig.web.json` (918 KB of JavaScript, 39 KB of CSS). A `shim.js` loaded before it
  defines `window.vault` as a proxy: each method posts `{ type: 'call', id, method, args }` through
  `acquireVsCodeApi().postMessage` and resolves with the `{ ok, value }` or `{ ok: false, message }` the host sends
  back under the same id. `onChanged` and `onJiraPushProgress` keep listeners for `{ type: 'event' }` messages;
  `pathsForFiles` is synchronous and answers from the `File` objects. The shim also reported CSP violations, page
  errors, every `keydown` (and whether it was `defaultPrevented`), and every drag event's `dataTransfer` to the host.
- **Host side.** `apps/desktop/src/main/vault-service.ts` imported and bundled as-is
  (`--platform=node --format=cjs --external:vscode`, 633 KB unminified with the core), a `WebviewPanel` with
  `enableScripts` and `localResourceRoots` set to the extension's `media` folder, and a handler per `VaultApi` method.
  Claude and Jira methods answered "not wired" (their status calls return "storage unavailable", so their buttons
  render).
- **Isolation.** VS Code from the e2e cache folder (`docs/dev/e2e.md`), started by Playwright's `_electron.launch` with
  a throwaway `--user-data-dir` and `--extensions-dir`, `VSCODE_*` and `ELECTRON_*` dropped from the environment, and
  `CLAUDE_CONFIG_DIR`, `COPILOT_HOME` and SessionsAI's folder settings pointed into the sandbox. The vault was a new
  one in the sandbox, seeded with the core's own `Vault` (an epic, three tasks, links, an attachment, a scratch
  note). The agent vault and the personal vault were never opened.
- **No OS side effects.** The host recorded `revealFileInOS` and `env.openExternal` instead of running them. The
  settings had `files.simpleDialog.enable` on, so VS Code's open dialog was drawn in the page, and
  `window.dialogStyle: custom`. One gotcha: with workspace trust off, VS Code opens a webview's link with no prompt
  unless `workbench.trustedDomains.promptInTrustedWorkspace` is on, so an early run may have handed two
  `https://example.com` links to the default browser before that setting was added.
- **Driver.** A Playwright script clicked and typed in the webview's frame and the workbench, read the vault back from
  disk after each write, and took screenshots (looked at, not kept).

## 3. Results by check

### 3.1 Rendering and writes (check 1)

| What | Result |
|---|---|
| Backlog table | Rendered, 4 rows, sidebar with scratch and projects |
| Board | Rendered, 4 cards |
| Item detail | Rendered with the tiptap editor, links and attachments |
| Scratch pad page | Rendered |
| Create an item (`+ New`, Summary, Create) | `createItem` wrote the file; the panel opened on the new key |
| Edit a description (tiptap, Ctrl+Enter) | `updateItem` wrote it to disk |
| Add a comment (tiptap, Comment button) | `addComment` wrote it to disk |
| Add a scratch note (capture box, Enter) | `addScratch` wrote it to disk |
| Turn on history (banner button) | `turnOnHistory` made the vault a git repository |
| Change on disk from another process | The watcher's snapshot reached the page through `onChanged` 474 ms after the write, and the row showed at 624 ms |

No page errors. The calls the UI made at start-up: `getSuggestedVault`, `getVersion`, `getTheme`, `getSnapshot`, then
`getRelated` and `claudeStatus` once an item was open.

**The panel loses its state when its tab is hidden.** Opening a file in the same editor group hid the panel; showing
it again reloaded the page (`getSnapshot` and the rest ran again), with the open item and view gone. A reply to a call
made just before the hide never arrived. Either `retainContextWhenHidden: true` on the panel (memory cost while
hidden) or the renderer saving its view state through the webview's `setState` fixes it.

### 3.2 Content Security Policy (check 2)

The policy that worked with no violation:

```
default-src 'none';
script-src 'nonce-<nonce>';
style-src <cspSource> 'unsafe-inline';
font-src <cspSource>;
img-src <cspSource> data:
```

`<cspSource>` is `webview.cspSource`; both script tags (shim and renderer) carry the nonce.

- **Scripts:** no `'unsafe-eval'` and no `'unsafe-inline'` needed. A nonce works; `script-src <cspSource>` would
  too, as the desktop's `'self'` does.
- **Styles:** without `'unsafe-inline'` there is one violation, `style-src-elem` from the renderer: tiptap's
  `injectCSS` adds a `<style>` element with ProseMirror's base rules. With it blocked, the editor's `white-space` is
  `normal` instead of `break-spaces`, so runs of spaces collapse while typing. So the desktop's
  `style-src 'self' 'unsafe-inline'` maps to `<cspSource> 'unsafe-inline'`, not to `<cspSource>` and a nonce, unless
  the renderer changes: tiptap's `injectCSS: false` with those rules moved into `index.css`, or tiptap's
  `injectNonce` with the nonce added to `style-src`. React's `style` props are set through the CSSOM and are not
  affected by `style-src`.
- **Fonts:** none are loaded; the UI uses system fonts. `font-src` can stay at `<cspSource>`.
- **Images:** `data:` as on the desktop. Nothing in the seeded vault loaded a remote image.
- **Webview `'self'`:** in a webview it is the `vscode-webview://` origin, not the extension folder, which is why
  `<cspSource>` replaces it.

### 3.3 Theme (check 3)

The UI's palette is chosen by `@media (prefers-color-scheme: light)` in `index.css`. In the webview that query
follows the operating system, not VS Code: it read light under Dark Modern, Light Modern and High Contrast alike, so a
dark VS Code showed the vault's light palette.

What VS Code gives the page: the body class `vscode-light`, `vscode-dark`, `vscode-high-contrast` (or
`vscode-high-contrast-light`), `data-vscode-theme-kind` and `data-vscode-theme-id` on the body, and about 960
`--vscode-*` variables, all updated live on a theme change.

A stylesheet of about 50 lines, loaded after the renderer's and keyed on those body classes, made the UI follow VS
Code in dark and light (checked by eye on screenshots): the surface tokens (`--bg`, `--bg-raised`, `--bg-inset`,
`--border`, `--text`, `--text-dim`, `--accent` and the rest) set from `--vscode-editor-background`, `--vscode-sideBar-background`,
`--vscode-input-background`, `--vscode-foreground`, `--vscode-textLink-foreground` and similar, and the identity hues
(status and priority) set to the desktop's dark or light values by theme kind. Custom properties declared on `body`
win over `:root` for everything inside it, so the renderer's own stylesheet needs no edit for this to work.

What the renderer would need: that bridge stylesheet in its own CSS behind a host flag, the theme button hidden
(`getTheme`/`setTheme` have nothing to do in VS Code), and its token contrast test (`tokens.test.ts`) relaxed or
pointed at the default themes, since VS Code themes are arbitrary. High-contrast themes would want their own hue set.

### 3.4 Keyboard (check 4)

Focus was in the webview (a click on the app title) unless the row says the editor. "Page" means the UI's own
handler saw the `keydown`; VS Code forwards every `keydown` in a webview to the workbench, so a key VS Code binds is
handled by both.

| Key | Page | VS Code | Who wins |
|---|---|---|---|
| Ctrl+K (UI: search everything) | Opened the vault's palette | Started a chord ("(Ctrl+K) was pressed. Waiting for second key") | **Both.** The next key goes to both: Ctrl+K then `m` typed `m` into the palette and opened VS Code's Change Language Mode picker over it; Ctrl+K then `y` typed `y` and VS Code said the chord is not a command |
| Ctrl+K in the tiptap editor (UI: link) | Opened the link form | No chord message seen | UI, as far as was seen |
| Ctrl+A (UI: check every row) | Checked all 4 rows | Nothing visible | UI |
| Ctrl+= and Ctrl+- (UI: zoom, in Electron's main process) | Received, no effect | Zoomed the whole window | VS Code |
| Ctrl+0 | Received | Reset the window's zoom | VS Code |
| Ctrl+P, Ctrl+Shift+P, F1 | Received | Opened Quick Open or the command palette | VS Code (both get it) |
| Ctrl+B (outside the editor) | Received | Toggled the side bar | VS Code |
| Ctrl+B in the tiptap editor (UI: bold) | Received | Toggled the side bar, and focus left the editor, so what was typed next was lost | **Both, and the edit breaks** |
| Ctrl+I, Ctrl+Z, Ctrl+Enter in the editor | Italic, undo, and save all worked | Nothing visible | UI |
| Ctrl+W | Received | Closed the vault's tab | VS Code |
| Ctrl+` | Received | Opened the terminal panel | VS Code |
| Ctrl+Shift+E | Received | Effect not measured (the side bar already showed the Explorer) | Not settled |
| `n`, `Shift+N`, `/`, `j`, `k`, `1`, `2`, `6`, `?`, `t`, `r`, Escape | Each did its job (new item dialog, scratch box, filter focus, row moves, views, help, trash) | Nothing | UI |

The zoom shortcuts live in the desktop's main process (`zoom.ts`), not the renderer, so in a webview they are simply
dropped: VS Code's own window zoom takes the keys and is the zoom a VS Code user expects. Nothing needs porting.

Ctrl+K and Ctrl+B are the real conflicts. Two ways out, neither tried: give the webview build other keys for them, or
have the extension contribute keybindings for those keys with `when: activeWebviewPanelId == '<panel id>'` bound to
a no-op command, so VS Code does nothing while the panel has focus and the page still gets the `keydown`.

### 3.5 File drop (check 5)

Drops were made with Chromium's own input path (CDP `Input.dispatchDragEvent` with a file, as the OS hands it over)
and with a real mouse drag from VS Code's Explorer.

| Source | What the page received |
|---|---|
| OS, no modifier | `dragenter` only, with type `Files`. VS Code's editor drop overlay took the rest; no `drop` reached the page |
| OS, Shift held | `dragover` and `drop`, type `Files`, one `File` with name, size and MIME type, `File.path` undefined, no `text/uri-list` |
| VS Code's Explorer, with or without Shift | Nothing at all. VS Code opened the file in an editor instead |

**No real path can be recovered in a webview.** There is no `webUtils`, `File.path` is gone, and Explorer drags never
reach the page. Shift+drop from the OS gives the file's bytes (readable with `File.arrayBuffer()`), so "copy in" could
send the bytes to the host and attach them from a temp file, but "link in place" needs a path and cannot work from a
drop. For files already in VS Code, an Explorer context-menu command ("Attach to vault item…", `explorer/context`)
would be the VS Code way.

**A path-less drop writes a wrong link.** The shim's `pathsForFiles` returned `''` for the dropped file, and
`VaultService.attachPaths` resolved `''` to the process's working folder, found a directory there, and added a
`folder` link to it (here VS Code's install folder) while reporting success. The desktop app can reach the same code:
Electron's `webUtils.getPathForFile` returns an empty string for a `File` not backed by a file on disk. A guard in
`attachPaths` (refuse an empty path) fixes both.

### 3.6 Dialogs and links (check 6)

| `VaultApi` call | VS Code API used | Result |
|---|---|---|
| `chooseVault` | `window.showOpenDialog({ canSelectFolders: true })`, then for a folder with no `items/`, `window.showInformationMessage(…, { modal: true, detail }, 'Create a vault here')` | Worked: the dialog opened, Escape returned `null`; an empty folder brought up the modal with the same text as the desktop's. VS Code's message API has no checkbox, so the desktop's "Keep an undo history with git" box needs a second question or a default |
| `attachViaDialog` | `window.showOpenDialog({ canSelectMany: true, openLabel })` | Worked: the picked file was copied into `attachments/` |
| `openTarget`, kind `external` | `env.openExternal` | Mapped and called (recorded, not run). The `http`/`https`/`mailto` allowlist kept working: a `file:` URL was refused |
| `openTarget`, kind `file` or `attachment` | `vscode.open` | Worked, but opens the file in a VS Code editor, not the OS's default app. `env.openExternal` with a `file:` URI would be the nearer match to `shell.openPath`; not tried, to keep the run from opening apps |
| `openTarget`, kind `folder` | `revealFileInOS` | Mapped (recorded, not run) |
| `revealPath`, kinds `vault`, `item`, `attachment` | `revealFileInOS` | Mapped (recorded, not run), with the desktop's "inside the vault" check kept |

**Links in descriptions open twice.** VS Code's script around every webview handles a click on any `<a href>` itself
and hands the URL to VS Code's opener, whether or not the page called `preventDefault`. The vault's markdown links
(`Markdown.tsx`) call `preventDefault` and then `openTarget`, so one click both called `openTarget` and brought up
VS Code's "Do you want Code to open the external website?" prompt. Stopping the click's propagation once the page has
handled it (tried in the shim, on `body`) left only `openTarget`. The url link rows (`<a target="_blank">` in
`ItemDetail.tsx`) have no click handler, so they go through VS Code's opener and its prompt only, which is acceptable,
but it bypasses the scheme allowlist `openTarget` keeps, and VS Code's opener accepts more schemes than the vault
does. Routing those rows through `openTarget` too would keep one rule.

### 3.7 A view in SessionsAI's activity bar container (check 7)

The spike's manifest contributed a webview view to SessionsAI's container id:

```json
"views": { "claudeSessions": [{ "type": "webview", "id": "vaultSpike.view", "name": "Vault (spike)" }] }
```

With SessionsAI loaded, the SessionsAI side bar listed two views, "Sessions" and "Vault (Spike)", and the spike's
`resolveWebviewView` ran. Without SessionsAI the same view showed up at the bottom of the Explorer instead. The
manifest reference allows it: `contributes.views` takes "custom view containers contributed by extensions" as well as
the built-in ones
([contribution points](https://code.visualstudio.com/api/references/contribution-points#contributes.views)).

So a companion does not need its own activity bar icon; it can join SessionsAI's, and still has a home when
SessionsAI is not installed.

## 4. `VaultApi` method groups through the bridge

Against the table in [`vault-integration.md`](vault-integration.md) section 2.4.

| Group | Result |
|---|---|
| Vault | `getSnapshot`, `turnOnHistory`: as-is. `chooseVault`: needed the VS Code dialog and modal (section 3.6), and loses the history checkbox. `getSuggestedVault`: answered `null`; the desktop's candidates are folders next to the app, which mean nothing in an extension, so a setting would replace it. `openVault`, `initVault`, `reload`: same host code, not tried from the UI |
| Reads | `getRelated`: as-is. `listItems`, `getAgenda`, `getHistory`, `listTrash`, `listScratch`, `listTrashedScratch`: same host code, not tried |
| Item writes | `createItem`, `updateItem`, `addComment`: as-is. `attachViaDialog`: needed `showOpenDialog`. `attachPaths`: needs a change; a webview drop has no paths (section 3.5). `updateItems`, `transitionItem`, `tickItem`, `moveItem`, `addLink`, `removeLink`, `relabelLink`, `deleteItem`, `restoreItem`: not tried |
| Scratch writes | `addScratch`: as-is. The rest: not tried |
| Projects | Not tried |
| OS | `revealPath`, `openTarget`: needed the VS Code APIs in section 3.6. `pathsForFiles`: cannot work in a webview. `getTheme`, `setTheme`: dropped, VS Code owns the theme (section 3.3). `getVersion`: as-is, answered by the host |
| Claude key | Not tried (status calls stubbed). `SecretStorage` is the counterpart, per `vault-integration.md` |
| Jira | Not tried (status calls stubbed) |
| Events | `onChanged`: as-is, through `postMessage`. `onJiraPushProgress`: not tried |

"Not tried" items run the same `VaultService` code as the ones that worked, so the risk there is in the UI around
them (the board's drag and drop with dnd-kit, for one), not in the bridge.

## 5. What this means for options 1 and 2

Both options put this same renderer in a webview, so the findings apply equally. Nothing here argues for one over the
other: the bridge is small, the host code is the desktop's own, and every gap has a fix in the renderer or the
host.

### Renderer changes the todo-vault repo would need (proposed TV items, not filed)

1. **Follow the host's theme.** A stylesheet keyed on VS Code's body classes, behind a host flag, and the theme button
   hidden when the host owns the theme (section 3.3).
2. **No inline style element from tiptap.** `injectCSS: false` with ProseMirror's base rules moved into `index.css`,
   so the webview's `style-src` needs no `'unsafe-inline'` (section 3.2).
3. **Stop handled link clicks from reaching the host.** `stopPropagation` beside `preventDefault` in `Markdown.tsx`,
   and the url link rows through `openTarget` (section 3.6).
4. **Refuse an empty path in `attachPaths`.** A bug today in the desktop app as well (section 3.5).
5. **Drops without paths.** In a webview: copy in from the dropped file's bytes, say that link-in-place needs the
   Explorer command, and tell the user to hold Shift. Needs a core entry point that attaches bytes, or a host that
   writes a temp file first.
6. **Keyboard in a host that binds keys.** Other keys for search and bold in the webview build, or a documented list
   of keys the host must claim with `when` clauses (section 3.4).
7. **Survive a reload.** Save the view, selection and open item through the webview's `getState`/`setState` (or
   accept `retainContextWhenHidden`) (section 3.1).

The host (whichever extension it is) also needs: the handler map, `chooseVault` without the checkbox, a vault folder
setting in place of `getSuggestedVault`, and Claude and Jira on `SecretStorage` if they come along.

### Revised effort for the UI part

The earlier estimate for the UI part in either option was about 7 to 11 PRs: 2 to 3 to move the renderer's
Electron-only bits behind `VaultApi`, 2 to 3 for the extension-host service and bridge, 1 to 2 for panel, CSP and
theme, and 2 to 3 for e2e.

Revised: **about 6 to 9 PRs.** The bridge and panel are 1 to 2, since `VaultService` bundles unchanged and the shim is
generic. The renderer changes above are 3 to 4 small TV PRs (items 1 to 3 and 7 can share, 4 is a one-line fix, 5 is
the largest). Keyboard is 1. E2e in VS Code stays 2 to 3, and is where the board's drag and drop, which this spike did
not try, would be proven.
