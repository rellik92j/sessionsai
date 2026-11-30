// The folder a CLI is started in. No VS Code imports here so it can be unit-tested with plain Node.

/**
 * `folder` with its drive letter in upper case on Windows (`c:\repo` becomes `C:\repo`); anything else, and every path
 * on other platforms, as it is. Claude Code keys a project's settings in ~/.claude.json (MCP servers, trust, allowed
 * tools) by the folder path, case-sensitively, and a terminal starts it from `C:\...`. VS Code's `uri.fsPath` gives
 * `c:\...`, so a chat started there would miss them all.
 */
export function launchFolder(folder: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' && /^[a-z]:/.test(folder) ? folder[0].toUpperCase() + folder.slice(1) : folder;
}
