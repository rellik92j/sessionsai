import * as path from 'path';
import { requireOnOwnRepo, vaultGitEnv } from './vaultGitEnv';

/**
 * Starts the bundled agent-vault MCP server (dist/vaultServerMain.js, SA-554). A session's server can inherit VS Code's
 * environment, and an entry's `env` can only set variables, not take them out. This process is the server's alone, so
 * they are removed here, before the server runs its first Git command.
 */
const kept = vaultGitEnv(process.env);
for (const name of Object.keys(process.env)) {
  if (!Object.hasOwn(kept, name)) {
    delete process.env[name];
  }
}
// Loaded this way, it also finds Git as the rest of SessionsAI does.
requireOnOwnRepo(path.join(__dirname, '..', 'vendor', 'vault', 'mcp-server.cjs'));
