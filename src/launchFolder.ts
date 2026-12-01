// The folder a CLI is started in. No VS Code imports here so it can be unit-tested with plain Node.

/**
 * `folder` with its drive letter in upper case on Windows (`c:\repo` becomes `C:\repo`); anything else, and every path
 * on other platforms, as it is. VS Code's `uri.fsPath` gives `c:\...`, and Claude Code compares folder paths
 * case-sensitively in two places that a `c:\...` start breaks:
 *
 * - It keys a project's settings in ~/.claude.json (MCP servers, trust, allowed tools) by the folder path, and a
 *   terminal starts it from `C:\...`, so a chat started in `c:\...` would miss them all.
 * - Its Agent tool refuses an `isolation: worktree` worktree whose path differs from the one git reports for it, and
 *   git reports `C:/...`. A session started in `c:\...` can start no isolated subagent, and each try leaves an empty,
 *   locked worktree under `.claude/worktrees/`.
 *
 * Every launch goes through this: the chat and Copilot CLI spawners and their launch folders in transcriptPanel.ts,
 * the terminal options and the copied resume command in extension.ts.
 */
export function launchFolder(folder: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' && /^[a-z]:/.test(folder) ? folder[0].toUpperCase() + folder.slice(1) : folder;
}
