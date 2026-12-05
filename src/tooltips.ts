import * as vscode from 'vscode';

// What every webview needs for media/tooltip.js (SA-289): its delay, VS Code's own `workbench.hover.delay`, so the
// pages' tooltips open as fast as the rest of VS Code's.

/** VS Code's hover delay in ms, or undefined when it is not a usable number (the page then uses 500). */
export function hoverDelay(): number | undefined {
  const v = vscode.workspace.getConfiguration('workbench').get<number>('hover.delay');
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
}

/** ` data-hover-delay="N"` for a page's `<body>`, or nothing. */
export function hoverDelayAttr(delay: number | undefined = hoverDelay()): string {
  return delay === undefined ? '' : ` data-hover-delay="${delay}"`;
}
