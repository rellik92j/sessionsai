# Tooltips in the webviews

The sidebar, the transcript tabs and the overview show their tooltips with one shared module, `media/tooltip.js` and
`media/tooltip.css`, not with Chromium's native `title` tooltip.

## The rule for new UI

Write `title`; the shared tooltip module shows it, so never style or position tooltips per element.

- In page markup (`media/*.js`) and in HTML the extension renders (`src/*.ts`), give an element a `title` as you
  always would. Setting `el.title = …` later works too.
- Don't build a tooltip of your own for one element, and don't add CSS that styles or places one. The one exception
  is the overview chart's breakdown (`#tip` in `media/overview.js`), which is a table, not text.
- Text with `\n` in it shows as separate lines.
- A new webview page loads `tooltip.css` and, before its own script, `tooltip.js`, and puts
  `data-hover-delay` on `<body>` (`hoverDelayAttr()` in `src/tooltips.ts`).

## What the module does

It takes over every `title` as it appears: at load, and whenever a script or a live update adds or changes one (a
`MutationObserver` on `title`). It moves the text to `data-tip` and removes `title`, so Chromium never shows a native
tooltip. A native tooltip is placed a fixed few pixels from the pointer's hotspot, so a large pointer (a bigger cursor
size, or display scaling) hides its first lines, and it closes as soon as the pointer moves.

Like VS Code's own hover, the tooltip then:

- opens after VS Code's `workbench.hover.delay` (500 ms by default), and at once when another one closed less than
  200 ms ago;
- opens below its element, and above it only when there is no room below. It lines up with the element's left edge,
  or, for an element wider than 240 px (a row), with the pointer. With room for all of it on neither side, it shows
  the lines that fit on the side with more room, the last one ending in "…". The first scroll takes the "…" away and
  keeps the height, so all of the text can be read. It does that by raising the line count, not by dropping the
  `short` class: a change of `display` would stop the scroll under way at its first step. The tooltip never lies over
  its element, where it would take the click meant for it, unless not even one line fits (SA-672);
- stays where it opened while the pointer is on the element or on the tooltip, so the pointer can move away from the
  text to read it, or onto it to select it, and closes 200 ms after the pointer leaves both;
- opens for keyboard focus too, when a key moved the focus to go somewhere (Tab, the arrows, Home, End, Page Up and
  Page Down), not for a click. Focus a page moves itself after another key does not open one: Escape closing a
  picker's list, or Enter picking from it, puts the focus back on the chip, and its tooltip would open where the list
  just was, over what the person reaches for next (SA-303). `opensOnFocus` has the list of keys;
- closes on any key (Escape included, which still does what it does on the page), a click, the window losing focus,
  or its element moving: a scroll, or the page redrawn around it with no scroll, such as a reply ending and the
  message box moving down. An open tooltip checks its element's place every 150 ms, since a tooltip left where its
  element was would cover whatever moved in under it, the element included, and a click there lands on the tooltip;
- opens only after the pointer has moved, not on a page that loads or redraws under a pointer resting where it was.

A webview's tooltip can't leave its frame, unlike VS Code's, so in a narrow sidebar a long tooltip wraps narrower.

## Screen readers

`title` gave a control, an image or a field its accessible name when nothing else named it, and a description
otherwise. Generic text (a `span`, `div` or `i`) and a `time` are never named from a title: Chromium leaves their name
empty and reads the title as their description, whether or not they have text. An icon inside a button or link is the
exception: the control's name is built from the icon's title, so the icon is labelled. The module
keeps that: `ariaKind` sets `aria-label` where the title was the name and `aria-description` where it was a
description, and adds nothing where the author's own `aria-description` or `aria-describedby` already wins. It
records what it set in `data-tip-aria`, so it never removes an `aria-label` a page set itself.

One difference is deliberate. Chromium named an icon-only button (a codicon and nothing else) by its icon font's glyph,
a private-use character, and read its title as a description. Now the title is that button's name.

## Tests

- `test/tooltip.test.js`: `ariaKind`, `place`, `linesIn`, `opensOnFocus` and `moved`, and the renderers' titles mapped to a name or a description.
- e2e, with every page's own markup: `sidebar-tooltip-*`, `transcript-tooltip-*`, `overview-tooltips`, and
  `picker-escape-opens-no-tooltip` in the chat area (Escape on a picker's list, then a tooltip whose chip moves). The
  `*-a11y-unchanged` scenarios and `overview-tooltips` compare Chromium's accessibility tree with the tooltips taken
  over and with every `title` put back (`window.__sessionsTooltip.pause()`), and allow only the icon-only buttons
  above to differ.
- In an e2e scenario, read what an element says on hover from `data-tip` (`el.dataset.tip`,
  `getAttribute('data-tip')`, or a `[data-tip^="…"]` selector), never from `title`, which the page no longer has.
  `tooltipState`, `checkTooltipHover` and `checkTooltipFocus` in `test/e2e/harness.mjs` check the tooltip itself.
- A tooltip for keyboard focus needs the window to keep the OS focus until it opens: the window losing focus drops a
  tooltip still waiting for the delay, and focus coming back does not bring it. Beside another e2e run, whose VS Code
  can take the OS focus between the Tab and the delay, `transcript-tooltip-keyboard-focus` once timed out with Resume
  focused, its focus ring showing, and no tooltip (SA-382). A second `BrowserWindow` opened and focused just after the
  Tab gives the same result every time. So when the wait runs out and the scenario's window has lost the OS focus,
  `checkTooltipFocus` takes it back, as `waitForKeyboard` does (see [e2e.md](e2e.md)), and does the click and the keys
  once more, with a `note: another window had the OS focus` line. A timeout names the window's OS focus, the page's
  `document.hasFocus()`, when the page's window lost focus after the click, whether the element still has the focus,
  and the tooltip's state.
