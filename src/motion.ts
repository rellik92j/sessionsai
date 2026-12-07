import * as vscode from 'vscode';

// VS Code's own `workbench.reduceMotion` setting for the sidebar's and the transcript's pages (SA-325). A webview's
// `prefers-reduced-motion` media query follows the operating system only, so with Windows' "Animation effects" off
// every spinner stood still even for someone who set VS Code's Reduce Motion to off. The pages get the setting as a
// class on <body> instead: `reduce-motion-on` stops animations, `reduce-motion-off` keeps them whatever the system
// says, and `reduce-motion-auto` (the default) leaves it to the system's media query, as before.

export type ReduceMotion = 'on' | 'off' | 'auto';

/** A `workbench.reduceMotion` value as the pages use it: 'on', 'off', or 'auto' for anything else. */
export function resolveReduceMotion(value: unknown): ReduceMotion {
  return value === 'on' || value === 'off' ? value : 'auto';
}

/** VS Code's Reduce Motion setting as it stands now. */
export function reduceMotionSetting(): ReduceMotion {
  return resolveReduceMotion(vscode.workspace.getConfiguration('workbench').get('reduceMotion'));
}

/** The <body> class for a Reduce Motion value. */
export function reduceMotionClass(value: ReduceMotion = reduceMotionSetting()): string {
  return `reduce-motion-${resolveReduceMotion(value)}`;
}
