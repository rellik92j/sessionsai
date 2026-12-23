import * as path from 'path';
import { REPO_VARS } from './vaultGitEnv';

/**
 * Starts the bundled agent-vault MCP server (dist/vaultServerMain.js, SA-554). A session's server can inherit VS Code's
 * environment, and an entry's `env` can only set variables, not take them out. This process is the server's alone, so
 * they are removed here, before the server runs its first Git command.
 */
for (const name of REPO_VARS) {
  delete process.env[name];
}
require(path.join(__dirname, '..', 'vendor', 'vault', 'mcp-server.cjs'));
