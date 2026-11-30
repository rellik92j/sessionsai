# Retaking the screenshots

The images in `docs/images/`, which the README and the user guide show, are taken by a script over sample sessions it
writes itself. Retake them when the UI they show changes.

```
npm run screenshots                          # every image
npm run screenshots -- --only stats,search   # only these, by file name without .png
npm run screenshots -- --out <folder>        # somewhere other than docs/images, to compare first
```

It bundles `dist/extension.js` first, so it shows the working tree as it is. A VS Code window opens and works through
the shots for about two minutes; leave it alone until it closes. Each line of output names an image, its size in
pixels and on disk. A shot that fails writes `<name>.failed.png`, the whole window at that moment, next to where its
image would go, and the command exits 1. Delete those before committing. `SCREENSHOTS_KEEP=1` keeps the sandbox (the
sample sessions and settings) and prints where it is.

Look at every image before committing it: the script checks that each shot could be taken, not that it looks right.

## How it runs

The script is `scripts/screenshots.mjs`. It reuses the end-to-end harness ([e2e.md](e2e.md)): `makeSandbox` for the
throwaway VS Code profile and session folders, `launch` for the VS Code in the shared download folder, and the same
helpers to open the sidebar, a transcript and a card's menu. So the same isolation holds:

- The real `~/.claude`, `~/.copilot` and VS Code chat folders are never read. The settings point every source of
  sessions into the sandbox.
- No model is called. Chat here and **Check now** talk to the stand-in `claude` (`test/e2e/stand-in-claude.mjs`). The
  script sets two environment variables the stand-in reads (see [e2e.md](e2e.md#the-stand-in-claude)), so the Chat here
  shot shows `claude-opus-5-5` and a `git tag` command rather than the stand-in's own names.
- `claudeSessions.claudeCommand` and `copilotCommand` are set back to `claude` and `copilot`, so **Copy resume
  command** shows the command a user would see rather than the harness's stub in the temp folder. No shot runs either.

On top of the harness's settings it sets one theme (Default Dark Modern), every tool's sessions in the sidebar, and no
secondary side bar. Every shot is taken in one window size, 1280 by 800, at 1.5 device pixels per pixel
(`--force-device-scale-factor`), whatever the screen. The title bar is never in a shot. The constants are at the top of
the script; the images together should stay under about 2 MB.

## The sample sessions

`scripts/screenshots/sample-sessions.mjs` writes them into the sandbox before VS Code starts. They belong to a
fictional developer, Alex, whose projects are under `C:\Users\alex\code\` on Windows (`/home/alex/code/` elsewhere):
`web-app`, `api-server`, `mobile-app`, `docs-site` and `infra`. None of these folders exist; only their names are read.

- **Claude Code:** one rich session, "Add a dark mode toggle to settings" in `web-app`, that ended a minute before the
  run, so its prompt cache is still warm. It has a slash command, a skill, a subagent run, a web search, to-dos, edits
  with diffs, a failed command, a table and a code block, a commit and a pull request. Then 46 shorter ones spread over
  six weeks of weekdays, on three models, with a prompt or two each. A few mention "rate limit", for the search shot.
- **GitHub Copilot CLI:** three sessions, one from three hours ago.
- **VS Code Chat:** two conversations.
- **Chat here:** one more Claude Code session, written only just before its shot. Chat here starts Claude Code in the
  session's folder, which has to exist, so this one is in the sandbox's work folder instead of under Alex's home. It is
  the last shot, so no other shot lists it.

Every name, path, id, hash and line of text is made up. The records are in the shapes the parsers read, as in
`test/fixtures/` (`claude-code`, `claude-subagents`, `copilot-cli`, `vscode-chat`). Times are relative to the start of
the run; everything else (costs, times of day) comes from a seeded random generator, so two runs give the same
pictures apart from the dates and times shown.

## Adding a shot

1. If the shot needs data the samples don't have, add it in `sample-sessions.mjs`, made up and in a fixture's shape.
2. Add an entry to `SHOTS` in `scripts/screenshots.mjs`: a `name` (its file name) and `take(ctx)`. `take` sets the
   window up and returns the box to keep, in page pixels: `workbenchBox(page)` for the whole window, or a box around
   elements (`around(page, boxes, pad)`) for part of it. An `after(ctx)` puts back anything the next shots would
   otherwise see, such as text in the search box. Each shot starts from an empty editor area (`resetWorkbench`).
3. Call `restMouse(page)` before returning, so no card or button is left looking hovered.
4. Run it alone with `--only <name> --out <folder>`, look at it, then run every shot into `docs/images/`.
5. Link it from the README or a guide page with alt text that says what the image shows. An image nothing links is
   deleted.
