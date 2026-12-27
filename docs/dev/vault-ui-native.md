# The vault UI in SessionsAI: embed the React renderer, or build it natively

Investigation for SA-428 under epic SA-419. The user picked option 1 of [`vault-integration.md`](vault-integration.md):
one extension, with a copied build of the vault's bundles from a pinned todo-vault tag. That leaves one question open:
where the vault UI inside SessionsAI comes from. This note compares three routes, lists the views the user's workflow
needs, and ends with a recommendation, a build order and the questions only the user can answer.

**Read against:** the todo-vault repo at commit `b88e0ab` (desktop 0.9.0, tiptap 3.31.3, React 19.3, dnd-kit 6.3.1)
and SessionsAI `dev` at `43e41ba` (0.6.100), on 2026-12-09. The todo-vault repo was only read. One measurement was
made outside both repos (section 5.4). Nothing was run in a VS Code window for this note; the webview findings it relies
on come from SA-424's spike ([`vault-webview-spike.md`](vault-webview-spike.md)). Paths are relative to the todo-vault
repo unless they start with `src/`, `media/`, `test/` or `docs/` (SessionsAI).

**Decision (user, in chat, 2026-12-09, after this note and the TV orchestrator's review): route 2, native SessionsAI
views, built in waves. A status-grouped list with a legal-moves picker is enough, with no board for now. Jira in VS
Code is left for later (not needed yet). The first wave edits descriptions as markdown text, with rich text a later
item.** Its build items are SA-433 (the vault service in the extension host), SA-434 (the sidebar view), SA-435 (the
item panel, read), SA-436 (the item panel, edits), SA-437 (session and item links both ways) and SA-438 (start a worker
on an item). Sections 1 to 7 below are the analysis as written, with the TV review's corrections applied in sections 1,
3.2, 5.6 and 5.7; the questions in section 7 are answered in [`vault-integration.md`](vault-integration.md)
sections 6 and 8.

**Added (user, in chat, 2026-12-22): the whole vault in an editor tab, as a list and then as cards.** The sidebar view is
too narrow for columns, sorting or parents with their children. SA-496 adds the list: one tab per window, sortable columns,
grouped by status or by parent. SA-497 adds the items as cards in status columns, in the same tab, which replaces "no
board for now" above. The list's rows and order are worked out in the extension host (`src/vaultTabModel.ts`), since
`backlogOrder` and `boardColumns` are in rules.cjs, which the page can't load. Closed rows are not drawn until asked
for, and rows out of view are skipped with `content-visibility` rather than a virtual list, so find, screen readers and
focus work as usual. Reading the vault from disk is the slow part (`scripts/measure-vault-view.mjs`), so a tab shown again
draws the last rows it had while the vault opens.

The cards (SA-497) are core's `boardLanes` over `visibleBoardStatuses`, so their columns and order are the desktop app's
board. The host sends both layouts, together and by project, as keys with every model: they don't depend on the list's sort,
and the page can then change between list, cards and lanes with nothing to wait for. All the columns share one scroller, so
`keepPlace` (`media/vaultPage.js`) treats them apart from a list: a list follows its focused row when rows come or go above
it, but following one card would move every other column, so a redraw of the cards never scrolls. What the user does brings
their card back into view instead (`renderForUser` and `setLayout` in `media/vaultTab.js`). A card's height comes from how
many lines it has, never from its text, so cards that `content-visibility` skips still have their real height.

**The formatted description editor (SA-522).** Section 5.4's tiptap, bundled apart and loaded on the first Edit; how it
keeps the file's text is in [`vault-embed.md`](vault-embed.md). In the page (`media/vaultItem.js`):

- The page still sends the host Markdown, so the checks for a change on disk and for another vault are the same for both
  editors. The page also keeps the editor's document, since the Markdown would lose an empty line on a tab switch.
- Its keys and link clicks are stopped at the editor's parent element. The e2e scenario `vault-item-description-keys`
  fails without either, so no key bindings of the extension's own were needed. Keys on macOS were not tried.
- A save can wait up to 30 seconds for the vault's write lock, and the boxes take typing meanwhile. Each save has a number,
  which the host sends back with the vault it was for. If the text is longer by then, the editor stays open, and the saved
  text becomes the one the draft starts from. A hidden tab's page is gone and never hears that its save landed: its draft
  comes back starting from the older text.
- `isAllowedUri` in `src/webview/extensions.ts` is for pasted links only. A link the file has already comes from the
  grammar's blocks, so it keeps an address the panel would not open. Cut and pasted, such a link becomes plain text.
- The bar's buttons and Ctrl+K hold the selection in the editor's own state, so a redraw or the address box loses nothing.
- ProseMirror's base styles are in `vaultItem.css`, and tiptap's `<style>` element is off, so the page's policy is as it was.

**Editing from a row or card (SA-498).** The pickers and their checks are in `src/vaultItemEditor.ts`, used by the item panel,
the tab and the sidebar view; an item has one edit running at a time across them. The menu is VS Code's own (`webview/context`), so its look,
keyboard and screen reader support come with it. Each row and card names its item in `data-vscode-context`, and the list
around them names the vault the rows are from, so a menu left open while the folder setting changes can't edit the same key
in the new vault. Two things differ from the panel. The picker opens from the rows the tab has, since a read of a vault of
600 items takes about a second; the item is still read again before a status, priority or assignee is written. And the new
value comes from core's memory once the write returns (`AgentVaultHost.items()`), not from the watcher, which reads the
vault again first. The page then knows it was the user's own edit, so a card may be scrolled to.

- VS Code gives the keyboard back to a webview tab after a picker. After a modal question asked just as a picker closed, it
  now and then gives it to the webview's outer frame, where no key reaches the page, so the tab takes it again then
  (`EditFrom.focus`).
- The same happens after a picker closed within about 270 ms of opening (SA-525, VS Code 1.151.1). The outer frame checks
  every 250 ms whether it has the keyboard. When it says "no" just before the picker closes, the message arrives after VS Code
  has given the keyboard back, and stops it from being passed on to the page 50 ms later. Pickers closed around such a check
  lost it in 10 of 96 tries.
- So an item's panel takes the keyboard again once the user has chosen, and after Escape by a key binding on the context
  `claudeSessions.vaultItemPicker`, as the sidebar's rows have (below). A picker closed any other way, such as by a click
  elsewhere, brings nothing back. The binding runs a command of the extension: VS Code's own, run in the same instant, comes
  before that message and still lost it (3 of 120 quick Escapes; then 0 of 120).
- Chromium clears a page's focused element when an element outside the page takes the focus: a picker, a question, or a plain
  input added to the workbench by script, with no VS Code code involved. It stays cleared when the page gets the keyboard back.
  After a switch to another window and back it is kept. So `media/vaultPage.js` and `media/vaultItem.js` (SA-525) each
  remember their last control and focus it again on the window's `focus` event.
- A key that closed a picker or question can still be down then, and its repeats go to that control. So the item panel ignores
  a repeated Enter, Space or Escape on a control it was not pressed on.
- macOS has no key for the right-click menu, so the page turns Shift+F10 into the same menu event there. Not tried on a Mac.

**The same menu on the sidebar's rows (SA-513).** One set of commands serves both lists: the `webview` in a command's argument
says which one the menu was in. The shared parts are `src/vaultRowMenu.ts` and `media/vaultRowMenu.js`.

- VS Code closes the menu before it opens the picker, so the picker has nothing to give the keyboard back to when it closes,
  and VS Code gives it to the editor area. In the tab that is the tab itself; from a side bar the keyboard is lost. So the
  view is focused once the user has chosen, before anything is asked or written, and again after a question.
- Not after a question that came late, once the user had gone to the editor (SA-539): VS Code gives the keyboard back there by
  itself (12 of 12 tries). It does not do so reliably for the view (lost in 24 of 60), so the call can't just go. The page says
  when it gets and loses the keyboard, and `EditFrom.left` is asked just before the question shows.
- The view's own menu and pickers take the keyboard from the page too, and that is not leaving: a question closes them, and
  VS Code then gives the keyboard to nobody (`BODY`). The page says when it lost it to its menu, and `RowPickers.open` tells
  of a picker. A picker closed by a click in the editor counts as leaving. A menu closed by one does not: nothing tells the
  page or the extension, so the view takes the keyboard after the question.
- The Command Palette and Go to File, opened from the view with F1, Ctrl+P or Ctrl+Shift+P (Cmd on a Mac), count as the menu
  does: the page sees the key before it loses the keyboard. A user who goes to the editor from there is taken back to the view.
- Not handled, and rare: the palette opened with a key the user has set, and pickers opened from the view's title menu or from
  an item's panel. The page can't see those, so a late question that closes one leaves the keyboard on `BODY`.
- An extension is not told why a picker closed. Focusing the view after every picker took the keyboard back from an editor
  the user had just clicked (6 of 6 tries), so Escape has a key binding instead: it closes the picker and focuses the view.
- That binding goes by the context `claudeSessions.vaultRowPicker`, on only while such a picker or box shows (`RowPickers`).
  VS Code keeps a context after the extension host is gone, so it is also switched off when the extension stops and starts.
- Only Escape is bound. Shift+Escape, or a key the user bound to close pickers, leaves the keyboard in the editor area.
- The Sessions view does the same for what its cards' menu opens (SA-528). Both views use `ViewKeyboard` and `RowPickers`
  (`src/rowPickers.ts`) and `media/viewKeyboard.js`, each with its own context and key binding, since the command a binding runs
  is fixed in `package.json`. The view goes down to the pickers as an optional argument (`MenuView`), so the same pickers opened
  from the palette or a transcript do nothing of this. VS Code's menu takes the focus off the card, so `media/sidebar.js`
  remembers the card (`returnTo`) and focuses it when the page gets the keyboard back.
- A session card's own buttons and Ctrl+Enter do the same (SA-542): `SidebarView` runs their commands with the argument the
  menu's have, and the page remembers the card, since a picker or question clears the page's focus too. VS Code does
  not always give the page the keyboard back between two questions (End Chat and Resume, then live in a terminal). So the
  view asks for it after the first (`ViewKeyboard.between`), and the second question goes by what the page says: a user who
  has clicked elsewhere by then stays there.
- Which of a ready item's two rows has the keyboard: the one in the section the menu was opened in, else the one in its status
  group, else the one in Ready, else the row beside it as in the tab. A change on disk goes by the same order.

**Dragging a card to another column (SA-518; user, in chat, 2026-12-22).** Section 5.3's "if a board is wanted later" is
now built, for the status; ranking within a column came later (SA-527, below). The drag is `media/vaultTabDrag.js`, with
pointer events rather than HTML5 drag and drop: a redraw during an HTML5 drag loses the event that ends it, and Playwright makes HTML5
drag events itself, so the tests would not have run the real thing. What follows from that:

- The page is told nothing once the pointer leaves it, even with the pointer captured. A release outside it is seen when the
  pointer comes back with no button pressed, and scrolling at an edge stops 1.5 s after the last movement.
- The host's messages wait while a card is dragged and are then drawn in order (`cardMoves`), so a drop lands on what was
  shown. The host checks the status the card had when it was picked up against the disk (`ItemEdit.move`). The write itself
  then loads the vault again, and a change in that gap is written over if the workflow allows the move, as with the menu.
- A dropped card is drawn in its new column before it is saved, unlike an edit from the menu, but always marked as being
  saved. Only the page knows it, so a page that loads again shows what is on disk. The host sends every key in core's order
  (`TabBoard.order`), which gives the card the place it will keep.

**Ranking a card within its column (SA-527; user, in chat, 2026-12-22).** By a drag, and with Alt+Up and Alt+Down. It waited
for todo-vault v0.15.0: until then one ranking could rewrite every item of the project. Now `moveItem` writes the moved
item and those before its new place that have no rank yet, and only the moved one gets a new `updated`. Measured on a
synthetic vault with the statuses and ranks of SA's 599 items: 1 file between ranked cards, 69 the first time at the end of
To Do, 256 the first time at the end of Done, which held the write lock for 10.5 s on a busy machine. The next one there
writes 1.

- The page sends one card to go next to, `after` or `before`, and the status its column has (`rank`). Which card that is
  follows the desktop app's board (`rankAt` in `media/vaultTabRows.js`): after one further down, before one further up, and
  the nearest of the same project on the way. A card being saved is never named, since its own place is not settled.
- The host reads the vault from disk, and refuses when either card has left the column (`ItemEdit.rank`). It then names both
  neighbours to `moveItem`, from the project's whole order of open or of closed items (`rankBetween`). With only the card
  above named, and that one closed by another program just before the write, the card landed in the wrong place and over a
  hundred items got a rank. With both named, core refuses.
- **The gap that is left:** core can't yet check a status under its write lock (TV-115), so another program can change one
  between that read and the write, which is up to 30 s if the lock is held. Its status is never written over. A card
  that was moved keeps its new status and gets the rank as well, and a warning says so. A neighbour that went to another
  open column, or a closed one below the card, leaves the card where it was dropped. A closed one above it is the refusal
  above.
- Presses are saved as one, since each write is a commit and takes about a second: when Alt is let go, when the page loses
  the keyboard, or 1 s after the last press (`cardMoves` in `media/vaultTabDrag.js`). Presses during a save are sent after
  it, and dropped if it fails. There is no Escape for them, as Windows uses Alt+Escape itself. A card back where it began
  is not saved. That goes by the cards that showed at the presses, since a filter typed later can hide the ones they passed.
- **Cards moved while others are being saved** are written in the order they were moved, status drops included, which is how
  the page draws them. The host starts each one, its read included, only after the one before (`editInTurn` in
  `src/vaultItemEditor.ts`): two read at once would both be put next to the same card, the wrong way round. And the page
  sends a card that waits for its presses or its own save before the next card's move, so the one it goes next to is still
  there.
- **When the window closes,** the moves the host has been asked for are finished before it closes the vault, and one asked
  for after that is refused (`AgentVaultHost.finishFirst`). It waits 30 s at most, as core does for the write lock, but VS
  Code ends the extension host 5 s after it asked it to stop (read in the code of 1.151.1). What is not saved by then is lost
  without a warning. That was so before the queue as well, for writes waiting in core.
- **When a card's move fails,** its later ones that were already asked for are given up. The first warning covers presses that
  follow each other in one page. A move of another kind, or from a page that has loaded since and shows the card where it was,
  gets a warning of its own.
- A tab hidden or closed while presses wait drops them as a whole: its page is gone before it can send anything (seen each
  time in 11 tries on Windows, with VS Code 1.151.1). Going to another view or editor group saves them, since the page stays.

## 1. Summary

- **The desktop UI does not show what the user reviews most.** The React renderer has no ready set, no
  `dependsOn` (neither shown nor editable), and nothing that singles out a `HANDOFF` comment (checked by search across
  `apps/desktop/src/renderer` and `src/shared`). The core has all three (`isReady`, `dependencies`, `dependents`, and
  `sessionStart`, the code behind `vault_prime`). So whichever route is taken, those views are new UI, written either in
  React in TV or natively in SA.
- **A good part of the renderer serves features the agent vault does not use in VS Code.** Agenda, calendar, trash,
  the scratch pad's promote flow and the draft-from-a-sentence settings come to about 1,200 of its 12,900 lines of
  TypeScript (16,300 with CSS), and the Jira screens to 2,175 more. The user opens only the agent vault in VS Code,
  where items have no due date unless the user gives one and nothing is deleted (`PROTOCOL.md`).
- **Effort, UI part only, beyond what TV-48 already plans:**

  | Route | SA PRs | TV PRs | Total |
  |---|---|---|---|
  | 1. Embed the React renderer | 5 to 7 | 5 to 8 | 10 to 15 |
  | 2. Native SessionsAI views, must-have set | 7 to 9 | 1 to 2 | 8 to 11 |
  | 2. Native, must-have set plus Jira push | 10 to 13 | 1 to 2 | 11 to 15 |
  | 3. Hybrid (native beside sessions, embedded renderer for the rest) | 7 to 10 | 4 to 8 | 11 to 18 |

- **Recommendation: route 2, native views, built in waves.** It matches the rest of SessionsAI, needs no renderer
  changes in TV, keeps SessionsAI's CSP and keyboard as they are, and puts the reviewing views next to the sessions
  they review. The costs are the ones listed in section 6: no rich-text editor in the first wave, the board's drag and
  drop written by hand or left out, Jira push to rebuild, and a second UI over the vault that has to follow TV's new
  features. If the user wants every desktop feature in VS Code from day one, route 1 is the cheaper way to get that.
  Route 3 costs the most and is only worth it if both of those are wanted.

## 2. The user's workflow, and what it needs

From the decisions recorded on SA-419 (User, in chat, 2026-12-09):

- The user uses only the agent vault. A VS Code vault UI opens only the agent vault; the personal vault stays in the
  desktop app.
- Both UIs stay editable. There is no read-only mode for now (TV-7 is on hold).
- The desktop app stays, for the personal vault and as a fallback for the agent vault.
- The Jira push comes into VS Code, with credentials in `SecretStorage`. Draft-from-a-sentence stays desktop-only.
- Today the user mainly reviews the agents' work: the ready set, items by status, an item's detail with its
  description, comments and HANDOFFs, its links and PRs, and its dependencies.

So the must-have bar is "review comfortably, and make the edits a reviewer makes": change a status, add a comment,
fix a field, follow a link to a PR. Writing long descriptions, planning epics and housekeeping are done by the agents
through the MCP server, or by the user in the desktop app.

## 3. The three routes

### 3.1 Route 1: embed the React renderer

SA-424's route. The renderer runs in a webview panel behind a `window.vault` shim over `postMessage`; the host side is
the desktop's `VaultService`, which TV-49 moves to a host-neutral `packages/host` and TV-51 bundles.

- **Reuses:** all of the renderer's views and their logic (`ordering.ts`, `item-form.ts`, `history-format.ts`,
  `@shared/links`), the tiptap editor and its mapping to the core's description grammar, dnd-kit on the board, the
  command palette, the Jira screens, and the desktop's 22 Playwright e2e files, which keep testing the renderer
  in Electron.
- **Rewrites or adds in TV:** the seven renderer changes in the spike's section 5 (theme from the host, TV-44's
  editor styles, TV-45's links, the empty-path guard (TV-43), drops without paths, keyboard, state across a reload);
  the renderer bundle in the embed target and its CI smoke test; and the ready set and dependency views the user's
  workflow needs, which the renderer lacks (section 1).
- **Adds in SA:** the handler map and shim (about 250 lines in the spike), the panel and its CSP, no-op keybindings
  for the keys VS Code also binds, the Jira host calls over `SecretStorage`, and e2e scenarios for the bridge.
- **Effort:** TV 5 to 8 PRs (theme 1; TV-44, TV-45 and the reload state 1 to 2; drops 1; keyboard 0 to 1; renderer
  bundle and CI 1; ready set and dependencies in React 1 to 2). SA 5 to 7 PRs (bridge, panel and CSP 1 to 2;
  keybindings 1; Jira host 1; e2e 2 to 3). Total 10 to 15. The spike's 6 to 9 did not count the missing views, the
  renderer bundle in the embed target, or Jira.
- **Size:** about +285 KB gzipped to the `.vsix` for the renderer (918 KB minified JavaScript and 39 KB CSS, from the
  spike).

### 3.2 Route 2: native SessionsAI views

Vault views written the way SessionsAI writes its own: a webview view in the SessionsAI side bar (like
`src/sidebarView.ts` with `media/sidebar.js`) and an editor panel for an item (like `src/overviewPanel.ts`), plain
TypeScript building HTML on the host or DOM in `media/*.js`, `@vscode/codicons`, `markdown-it` for descriptions and
comments (`src/markdown.ts`), the shared tooltip module, `getState`/`setState` for view state, and VS Code's own
QuickPick, input boxes and commands wherever a page control is not needed. The host side is the same `VaultService`
bundle route 1 uses (TV-49, TV-51), called directly from the extension host with no message bridge.

- **Reuses:** the core and `VaultService` from the embed bundle; the core's `isReady`, `dependencies`, `dependents`,
  `sessionStart`, `classifyLinkTarget` and the description grammar; SessionsAI's page conventions, CSP, tooltip
  module, picker pattern and e2e harness.
- **Rewrites:** every view it offers, in SA. Logic that lives in the desktop app today, not in the core (`ordering.ts`
  for the board's rank order, `item-form.ts`, `history-format.ts`, `@shared/links`), is either moved into the core or
  the host package by TV (the logic move, 1 to 2 PRs, filed as TV-55 and TV-56) or written again in SA. Moving it is better: it is the drift the
  core's `description.ts` comment warns about. The link rules are part of it: the allowlist (`ALLOWED_EXTERNAL_SCHEMES`
  and `openTarget`'s refused file types) is desktop main-process code, not renderer code, so it has to move before a
  native view can call it (TV orchestrator's review of this note).
- **Effort:** the must-have set in section 4 is 7 to 9 SA PRs. TV adds 1 to 2 (the logic move above), and 1 more later
  if rich editing moves `RichEditor.tsx`'s mapping into the core, so about 8 to 11 PRs in all. Jira push adds 3 to 4 SA
  PRs (section 5.8). The nice-to-have views are 1 PR each, listed in section 4.
- **Size:** a few tens of KB of SA code; the renderer bundle is not shipped. Rich editing later would add about 120
  KB gzipped (section 5.4).

### 3.3 Route 3: hybrid

Native views for what sits beside sessions: an items view in the SessionsAI side bar with the ready set and items by
status, a read-only quick look at an item (description, latest HANDOFF, links, dependencies), and the item on a
session's row. The embedded renderer opens for anything else: full editing, the board, Jira, the scratch pad,
history.

- **Reuses:** route 1's reuse, plus SessionsAI's conventions for the native part.
- **Rewrites:** route 1's TV changes, except that the ready set and dependencies could stay native-only (saving 1 to
  2 TV PRs); route 1's SA bridge and keybindings; and the native list and quick look.
- **Effort:** SA 7 to 10 (route 1's 5 to 7, plus the native list and quick look 2 to 3), TV 4 to 7 (route 1's,
  without the ready set and dependencies in React, plus 0 to 1 for the logic move the native part also wants), or 5 to
  8 with the ready set in React as well. Total 11 to 18.
- **Two UIs inside SessionsAI** that look different from each other: a reviewer moves from a codicon list into a page
  with its own fonts, glyphs and tooltips. Each side carries its own e2e.

### 3.4 Common to every route

These are not part of the comparison and are counted in none of the figures above: the core and server embed and the
sync script (TV-40, TV-48's children, and SA's sync item), the Jira host code made host-neutral in TV for the Jira
push (section 5.7, 1 PR), the MCP server passed to SessionsAI's sessions, and the
integration ideas in [`vault-integration.md`](vault-integration.md) section 5 (the session's item on its row and in
the transcript header, its latest HANDOFF in Session details, "start a worker on this item"). Those last ones are
native SessionsAI UI in every route, because they live in SessionsAI's own pages, so some native vault UI is built
whichever route is picked.

## 4. Views and actions for the native route

From the desktop app's screens (`apps/desktop/src/renderer/src`, line counts with CSS excluded). **Must** = needed for
the workflow in section 2; **nice** = useful, after the must-have set; **skip** = not for the agent vault in VS Code,
or already covered by VS Code or the desktop app.

| Desktop screen or action | Lines | Class | In SessionsAI |
|---|---|---|---|
| Ready set (not in the desktop app) | none | **Must** | A section at the top of the items view: `sessionStart`'s ready rows in work order, with what each is waiting on hidden behind a count |
| Items by status: board columns (`Board.tsx`) or the backlog table (`BacklogTable.tsx`, `App.tsx`) | 548, 145 | **Must** (the grouping), **nice** (the board's layout) | The items view groups rows by status (in progress, in review, blocked, todo; done and disregard collapsed), with a project filter and a text filter, as the sessions list does |
| Board drag and drop (dnd-kit): status change across columns, rank within one | in `Board.tsx` | **Nice** | Status changes through a picker first; drag later if wanted (section 5.3). The status part was added in SA-518 |
| Backlog tree (parent and child, collapse), bulk bar (`BulkBar.tsx`) | 261 | **Nice** | Children are shown in the item panel; bulk edit later |
| Item detail, read (`ItemDetail.tsx`): summary, fields, description, children, linked from, attachments | 1,240 | **Must** | An editor panel per item: fields as chips, description through `markdown-it`, children and backlinks as rows that open their item |
| Dependencies and dependents (not in the desktop app) | none | **Must** | Two rows of keys with status, in the panel and on the item's row as a "waiting on N" chip |
| Comments, read, with HANDOFFs set apart | in `ItemDetail.tsx` | **Must** | Newest first or oldest first, the latest HANDOFF pinned at the top of the panel |
| Add a comment | in `ItemDetail.tsx` | **Must** | A `textarea` like the transcript's composer, with the author set by a setting (the protocol's `author` field) |
| Links, read and open: PRs, branches, files, items (`ItemDetail.tsx` link rows) | in `ItemDetail.tsx` | **Must** | `url` through `env.openExternal` with the core's scheme allowlist; `file` and `folder` through `vscode.open` and `revealFileInOS`; `item` opens that item |
| Links, add, remove, relabel (`LinkLabelEditor`) | in `ItemDetail.tsx` | **Nice** | Input boxes and a QuickPick of link types |
| Field edits: status, priority, assignee, labels, summary (`Editable.tsx`, `ItemFormFields.tsx`) | 576, 241 | **Must** | Status and priority through QuickPicks offering only the moves the workflow allows; assignee and labels through input boxes with the known values; summary inline |
| Field edits: parent, category, reporter, dates, cadence, estimate | in `ItemDetail.tsx` | **Nice** | Same pickers |
| Dependencies, edit | none | **Nice** | QuickPick of keys, through `addDependencies` |
| Description editing (`RichEditor.tsx`, tiptap) | 452 | **Must** as markdown text, **nice** as rich text | A markdown `textarea` with the rendered view beside or after it (section 5.4) |
| Create an item (`CreateDialog.tsx`) | 189 | **Nice** | The agents create almost everything; a short QuickPick and input box flow later |
| Search everything (`CommandPalette.tsx`, Ctrl+K) | 399 | **Nice**, cheap | A command with a QuickPick over keys and summaries, bindable by the user |
| Scratch pad (`ScratchPage.tsx`, `ScratchSection.tsx`, `PromotePanel.tsx`) | 825 | **Nice** (read the `friction:` notes), **skip** (promote) | A read-only list first |
| History (`History.tsx`, per item and whole vault) | 321 | **Nice** per item, **skip** whole vault | A collapsed section in the item panel |
| Agenda, calendar (`Agenda.tsx`, `CalendarView.tsx`) | 383 | **Skip** | The protocol sets no due dates unless the user gives one, and recurring items are never claimable work |
| Trash, restore (`TrashPanel.tsx`) | 111 | **Skip** | The protocol never deletes; the desktop app keeps it |
| Projects: create, edit, move, hide (`ProjectDialog.tsx`, `HiddenPanel.tsx`) | 271 | **Skip** (manage), **must** (filter by project) | The project filter only |
| Jira: settings, mapping, push (`JiraSettings.tsx`, `JiraMapping.tsx`, `JiraMappingExtras.tsx`, `JiraValueField.tsx`, `JiraPush.tsx`) | 2,175 | Decided in by the user, not part of the review workflow | Push in a later wave; mapping could stay in the desktop app (section 5.8, question 3) |
| Vault folder, welcome, turn on history (`Welcome.tsx`, `HistorySetup.tsx`) | 172 | **Must** (the folder), **skip** (the rest) | A setting for the agent vault's folder, refusing a folder that is not a vault |
| Claude key, draft-from-a-sentence (`ClaudeSettings.tsx`, `promote.ts`) | 269 | **Skip** | Desktop-only, decided |
| Theme toggle, shortcut help, paste split (`theme.ts`, `ShortcutHelp.tsx`, `PastePrompt.tsx`, `usePasteSplit.ts`, `paste.ts`) | 312 | **Skip** | VS Code owns the theme and keybindings |

**The must-have set, estimated:**

1. Vault host service in SA: the folder setting, open and watch through `VaultService`, writes serialized, and a
   refusal for a folder that is not a vault (1 PR).
2. Items view in the SessionsAI side bar: ready set, items by status, project and text filters, open an item (1 to 2).
3. Item panel, read: fields, description, comments with the HANDOFF pinned, links, dependencies, children, backlinks
   (2).
4. Item panel, edits: status, priority, assignee, labels, summary, a comment, the description as markdown (2).
5. E2e support: a seeded throwaway vault in the sandbox and a `vault` area in `test/e2e/run.mjs` (1, with each PR
   above adding its own scenarios).

About 7 to 9 SA PRs, plus 0 to 1 TV PR for the logic move.

## 5. Each route against the questions in the item

### 5.1 Look and feel against the rest of SessionsAI

- **Route 1.** The renderer has its own design: `system-ui` 13 px on `body`, its own palette in `index.css` (3,400
  lines), Unicode glyphs for icons rather than codicons, and 79 `title` attributes that Chromium shows as native
  tooltips. The spike's bridge stylesheet maps its tokens onto VS Code's colours, so the theme follows VS Code, but the
  fonts, spacing, icons and controls stay the desktop's. SessionsAI's tooltip module (`media/tooltip.js`) could be
  loaded into the page, since it takes over any `title`, but it is SA code inside a TV page, and its e2e checks
  (`docs/dev/tooltips.md`) would not cover the renderer's markup. High-contrast themes need a hue set of their own.
- **Route 2.** Matches by construction: `--vscode-font-family`, codicons, the shared tooltip module with
  `data-hover-delay`, VS Code's QuickPick and input boxes, the theme's colours and high contrast with no mapping.
- **Route 3.** The native part matches; the embedded part looks like route 1. The seam is visible each time a review
  turns into an edit.

### 5.2 The e2e cost in SessionsAI's harness

SessionsAI's harness (`test/e2e/harness.mjs`, about 300 scenarios in six areas) drives webviews through Playwright
frames in a sandboxed VS Code, and seeds everything a scenario reads.

- **Every route** needs a seeded throwaway vault in the sandbox and a setting pointing at it, the way
  `CLAUDE_CONFIG_DIR` is seeded today (about 1 PR).
- **Route 1.** SA's scenarios test the bridge, the panel, the keybinding no-ops and the host calls (2 to 3 PRs); the
  renderer's own behaviour stays covered by TV's 22 desktop e2e files. The catch is coupling: SA's scenarios select
  elements in a page TV writes, so a renderer change at a new tag can turn SA's e2e red with nothing to fix in SA's
  repo. Either SA's scenarios touch the renderer as little as possible, or TV keeps a set of stable `data-` hooks as
  part of the embed contract.
- **Route 2.** Each view PR adds its own scenarios, as SA's UI PRs do today, with SA's selectors; nothing depends on
  TV's markup. The e2e cost is part of the 7 to 9 PRs, not on top of them.
- **Route 3.** Both.

### 5.3 The board's drag and drop

- **Route 1.** dnd-kit (React only, `@dnd-kit/core` has React as a peer) works as on the desktop. The spike did not try
  a drag in the webview; it is the first thing route 1's e2e has to prove. A drag from VS Code's Explorer never reaches
  a webview (spike, section 3.5), but that only matters for files, not cards.
- **Route 2.** The must-have set has no drag: status moves through a QuickPick that offers only legal moves, which is
  what the desktop's dimmed columns express. If a board is wanted later (nice), there are two ways:
  - HTML5 drag and drop or pointer events in `media/`, with the desktop's rules (legal moves only, no cross-project
    drop, rank from the neighbours, `ordering.ts` from the core once moved) written again: 1 to 2 PRs, with
    keyboard moves for accessibility;
  - a VS Code `TreeView` with a `TreeDragAndDropController` (in the API well before 1.123, SessionsAI's floor):
    status groups as tree nodes, drag between them for a transition, native keyboard and theme. It gives a list, not
    columns, and a tree in a side bar is a different style from SessionsAI's webview sidebar. Not tried.
- **Route 3.** The board is in the embedded part, as route 1.

### 5.4 The rich-text editing tiptap gives today

The desktop edits descriptions and comments in tiptap through `RichEditor.tsx`, which maps tiptap's document to and
from the core's description grammar (`todo-vault/description`), and falls back to markdown source when the text does
not round-trip (`isLosslessDescription`). The file on disk is markdown either way.

- **Route 1.** Kept as it is, once TV-44 removes the injected `<style>` (or the CSP keeps `'unsafe-inline'`).
- **Route 2.** The must-have set edits markdown as text, in a `textarea` like the transcript's composer, with the
  rendered view beside it. The user reviews more than writes, and the agents write descriptions through the MCP
  server, so this is the main thing route 2 gives up. Rich editing later is possible without React: tiptap is
  framework-neutral. `@tiptap/core` with `@tiptap/starter-kit`, bundled with SessionsAI's esbuild for the browser,
  minified, came to 380 KB (120 KB gzipped), measured in a temp folder against the todo-vault repo's installed
  packages. It would need the `docFromBlocks` and `blocksFromDoc` mapping, which lives in `RichEditor.tsx` today, moved
  into the core so both UIs share it (1 TV PR), and tiptap's base styles in a stylesheet, as TV-44 does, to keep
  SessionsAI's CSP free of `'unsafe-inline'` (SA's own pages have none today).
- **Route 3.** Rich editing in the embedded part; the native part only reads.

### 5.5 Keyboard conflicts (SA-424 section 3.4)

- **Route 1.** The renderer binds Ctrl+K (search) and Ctrl+B (bold), which VS Code also takes; Ctrl+B in the editor
  toggles VS Code's side bar and loses what is typed next. It also binds bare letters (`n`, `j`, `k`, `x`, `t`, `1` to
  `6`), which are fine in a webview but are not VS Code's way. Fix: other keys in the webview build, or SA contributes
  no-op keybindings with `when: activeWebviewPanelId == '<panel id>'` for the conflicting keys. Either way TV and SA
  agree on a key list and keep it in step.
- **Route 2.** No conflict by construction: actions are commands, and keys are contributed keybindings with `when`
  clauses, listed in VS Code's Keyboard Shortcuts editor and rebindable there. In-page keys are the ones SessionsAI's
  pages already use (arrows, Enter, Escape in pickers and lists).
- **Route 3.** Route 1's conflicts, in the embedded panel only.

### 5.6 Two UIs over one vault drifting apart

The vault already has three writers that must agree: the desktop app, the MCP server and the CLI. A second UI, and a
fourth writer, is the question here.

- **Route 1.** One UI codebase. Features TV adds reach SessionsAI at the next tag SA syncs; the risk moves to the
  bridge (a new `VaultApi` method needs a handler in SA's map before the feature works) and to the host differences
  (theme, keys, drops). A typed `VaultApi` in the embed bundle lets SA's build fail on a method it does not handle.
- **Route 2.** Two UIs. When TV adds a field, a status, a link type or a view, the desktop has it and SessionsAI does
  not until an SA PR follows. What limits the damage:
  - all reads and writes go through the core's `Item` type and `VaultService`, so SessionsAI never parses files and
    never writes a shape the core rejects; a field it does not know is kept on every write, because the core writes
    it;
  - rules that are logic, not layout (rank order, legal transitions, the link scheme allowlist, the description
    grammar), live in the core or the host package, where both UIs call them (the logic move, 1 to 2 TV PRs, section
    3.2). Some of this is not in the core today: the link allowlist (`ALLOWED_EXTERNAL_SCHEMES`, `openTarget`'s refused
    file types) is desktop main-process code, so it moves in that same step;
  - the native UI's scope is the review workflow, not the whole app, so most of TV's new features (agenda, calendar,
    personal-vault features) need nothing in SA;
  - an "Open in the vault app" action on an item, as a fallback for anything the native UI does not show. The desktop
    app cannot be told which item to open today (`vault-integration.md`, proposed TV item 4), so this opens the app
    only, unless that TV item is filed.
  The cost that remains: a vault change that matters to reviewing (a new field the user wants to see) needs one SA PR
  per such change. The TV orchestrator's plan-first contract for `VaultApi` and the host service (SA-419, the TV
  orchestrator's comment) is the natural place to flag those.
- **Route 3.** Both kinds of drift, for the native part and the bridge.

### 5.7 What changes in TV's work

| TV work | Route 1 | Route 2 | Route 3 |
|---|---|---|---|
| TV-40, TV-49, TV-50, TV-51, TV-52 (core, server and host embed) | Needed | Needed | Needed |
| Renderer bundle in the embed target, and its CI smoke test | Needed | **Not needed**: the embed target ships no renderer | Needed |
| TV-44 (tiptap base styles in `index.css`, CSP without `'unsafe-inline'`) | Needed, or SA's panel keeps `'unsafe-inline'` | Not needed for SA. Still a small desktop hardening if TV wants it | Needed, as route 1 |
| TV-45 (every item-view link through `openTarget`) | Needed (links open twice otherwise) | Not needed for SA. Still closes the desktop's two-allowlists gap (its own description says so) | Needed |
| Theme from the host (spike item 1, not filed) | Needed | Not needed | Needed |
| Keyboard in a host that binds keys (spike item 6, not filed) | Needed | Not needed | Needed |
| State across a reload (spike item 7, not filed) | Needed, or `retainContextWhenHidden` | Not needed | Needed |
| Drops without paths (spike item 5, not filed) | Needed for attaching by drop | Not needed: attaching is a command and a file dialog, or an Explorer context menu | Needed |
| TV-43 (empty path in `attachPaths`) | Needed | Desktop bug, still worth fixing | Needed |
| Ready set and dependencies in the React UI | Needed for the user's workflow | Not needed (native) | Optional |
| Desktop logic moved into the core or host (`ordering.ts`, `item-form.ts`, the link rules in desktop main, `RichEditor.tsx`'s mapping) | Not needed | Wanted (1 to 2 PRs; the mapping, 1 more, only if rich editing comes later) | Wanted for the native part |
| Jira host code (`apps/desktop/src/main/jira-*.ts`, credentials) in the host package (TV-53, TV-54) | Needed for Jira in VS Code | Filed, but SA does not need it until Jira comes back (decided "not needed yet") | Needed |

The last row was a gap in TV-48 as first filed: TV-49 moves `VaultService`, but the Jira handlers, mapping and
credentials live beside it in `apps/desktop/src/main` (`index.ts` lines 530 to 635 and the `jira-*.ts` modules).
Whatever the route, bringing the Jira push into VS Code needs that code host-neutral too. TV filed TV-53 and TV-54 for
it. The user then decided Jira is **not needed yet** (the agent vault is not pushed to Jira today), so SA does not
need them until Jira comes back.

### 5.8 Jira push

The user decided the Jira push comes into VS Code. It is the largest single block of desktop UI (2,175 lines), and
the push itself is host code (`jiraPreviewPush`, `jiraPush`, `jiraMarkInSync`).

- **Route 1** gets the screens with the renderer; SA adds the host calls over `SecretStorage` (1 PR), and TV makes the
  Jira host code host-neutral (section 5.7).
- **Route 2** splits it. The mapping is saved in the vault's `jira-map.yaml`, so a mapping made in the desktop app
  applies in VS Code. A native push needs: credentials in `SecretStorage` through input boxes and a connection test (1
  PR), a push preview listing what would change, with the fields the mapping marks "ask" as input boxes and progress
  through `withProgress` (1 to 2), and mark-in-sync and the uncertain-match resolution (1). 3 to 4 SA PRs, with the
  mapping screens left in the desktop app. A native mapping editor would add 2 to 3 more.
- **Route 3** gets the screens through the embedded part.

## 6. Recommendation

**Route 2: native SessionsAI views, in waves.**

1. **The workflow it serves is narrow and is SessionsAI's own.** The user reviews agents' work. The views for that
   (ready set, items by status, dependencies, the latest HANDOFF) are missing from the renderer anyway, and they sit
   best beside the sessions that produced the work: in the same side bar, with the item's sessions one click away.
2. **It costs less for what the user uses.** 7 to 9 PRs, nearly all in SA, for the must-have set, against 10 to 15
   across both repos for route 1, much of which goes into making a desktop UI behave inside VS Code (theme, keys,
   drops, links, CSP, reload) and into features the agent vault does not use.
3. **It keeps SessionsAI consistent and its tests its own.** Codicons, the tooltip module, VS Code's pickers and
   keybindings, a CSP with no `'unsafe-inline'`, and e2e scenarios that do not break when TV changes its markup.
4. **It shrinks TV's share to the host and server**, which TV-48 already plans. TV-44 and TV-45 become ordinary
   desktop work, to keep or drop on their own merits, and the embed target ships no renderer bundle.

What the user gives up with route 2, at least for a while: rich-text editing (markdown text instead), the board's
drag and drop (a status picker instead), everything in the "nice" and "skip" rows, and the Jira mapping screens
(made in the desktop app). The desktop app stays and covers all of those for the agent vault.

Choose **route 1** instead if the user wants the whole desktop UI in VS Code from the start, including the board, rich
editing and Jira mapping, and accepts a UI that looks like the desktop app inside SessionsAI. Choose **route 3** only
if the user wants both the native review views and the full desktop UI in VS Code; it costs the most and carries both
kinds of drift.

### Proposed build order for the UI part (route 2)

The orchestrator files these under SA-419 once the user picks. They depend on TV-49 and TV-51 (the host bundle) and on
SA's sync item.

1. **SA:** vault host service: the agent vault folder setting, open and watch through the embedded `VaultService`,
   refuse a folder that is not a vault; e2e support for a seeded throwaway vault (a `vault` area).
2. **SA:** items view in the SessionsAI side bar: ready set, items by status, project and text filters.
3. **SA:** item panel, read: fields, description, comments with the latest HANDOFF pinned, links opened through the
   allowlist, dependencies and dependents, children, backlinks.
4. **SA:** item panel, edits: status and priority pickers with legal moves only, assignee, labels, summary, add a
   comment, description as markdown text.
5. **SA:** the session's item on its sidebar row and in the transcript header, and the item's sessions in its panel
   (`vault-integration.md` section 5; shared with every route).
6. **TV (if wanted):** move the rank order, link rules and form rules the renderer keeps to itself into the core or
   the host package, so both UIs call one copy. Can run beside 2 to 4.
7. **TV:** make the Jira host code host-neutral beside `VaultService` (extends TV-48).
8. **SA:** Jira push: credentials, preview, push, mark in sync (3 to 4 PRs).
9. **Later, as asked:** search everything (QuickPick), links and dependencies editing, create an item, scratch notes
   (read), per-item history, a board, rich-text editing (with `RichEditor.tsx`'s mapping moved into the core first).

## 7. Questions for the user

1. **Which route?** Native views for reviewing (route 2, recommended), the desktop UI embedded whole (route 1), or
   both (route 3)?
2. **Is markdown text enough for editing a description in VS Code,** with rich editing left to the desktop app or a
   later item? (Route 2 only.)
3. **Jira in VS Code: push only, or the mapping too?** The mapping is saved in the vault, so it could stay a
   desktop-app task while pushing moves to VS Code. And is the agent vault pushed to Jira today at all?
4. **Board or list?** Is a status-grouped list with a status picker enough, or is the drag-and-drop board part of how
   you review? (Route 2 only.)
5. **TV-44 and TV-45:** if route 2 is picked, keep them as desktop hardening, or close them?
