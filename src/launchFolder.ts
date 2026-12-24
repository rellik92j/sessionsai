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

/**
 * The first character of `folder` that a shell could act on in the copied line's `cd "<folder>"`, or undefined when
 * there is none. The line may be pasted into PowerShell, cmd, Git Bash, bash or zsh, and the folder comes from the log.
 *
 * Narrower than unsafeShellPath (copilotChat.ts), whose paths go to a program, maybe through an npm shim: `cd` is the
 * shell's own command, so `& ; , = ^` and every accent are literal in the quotes, and `R&D` keeps its line. Refused:
 * - `"`, and the curly double quotes PowerShell reads as one: they end the string.
 * - `$` and a backtick: variables, commands and escapes in PowerShell, bash and zsh.
 * - `!`: an earlier command from the history, in bash and zsh.
 * - Control characters: a line break runs what comes before it.
 * - On Windows, a `%` with another after it, which cmd reads as a variable. One alone is literal.
 * - Elsewhere, a `\` before another or at the end, where it escapes what follows. On Windows it is the separator,
 *   and copiedFolder drops one at the end.
 */
export function unsafeInCopiedFolder(folder: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const acts = platform === 'win32' ? /[\p{Cc}"\u201C-\u201E$`!]|%(?=[^]*%)/u : /[\p{Cc}"\u201C-\u201E$`!]|\\(?=\\|$)/u;
  return acts.exec(folder)?.[0];
}

/**
 * `folder` as the copied line's `cd "<folder>"` writes it: as launchFolder gives it, and on Windows without a `\` at
 * the end. In Git Bash that one escapes the closing quote, so what follows in the path can run once the line is pasted
 * again. It is the same folder without it, except for a bare root (`C:\`), which stays: it has no text to run.
 */
export function copiedFolder(folder: string, platform: NodeJS.Platform = process.platform): string {
  const cwd = launchFolder(folder, platform);
  return platform === 'win32' && !/^(?:[A-Z]:)?\\+$/i.test(cwd) ? cwd.replace(/\\+$/, '') : cwd;
}
