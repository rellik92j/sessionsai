// The skills Claude Code would find, read from their folders (docs/dev/claude-stream-json.md section 18). An
// `initialize` reply does not say which names are skills (SA-187), so the `/` menu's probe counts a name as one when a
// folder here holds it. A name that is not in the reply is never shown, so a folder too many does no harm.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { readdirSync, readFileSync } from 'fs';
import * as path from 'path';

/** At most this many plugin folders are read, so an odd plugins file cannot make the scan long. */
const MAX_PLUGINS = 200;

/** The names of the folders in `dir`; none when it cannot be read. */
function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** The parsed JSON in `file`, or undefined when it is missing or not JSON. */
function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The `name` in a plugin folder's `.claude-plugin/plugin.json`, when it has a usable one. */
function manifestName(dir: string): string | undefined {
  const m = readJson(path.join(dir, '.claude-plugin', 'plugin.json'));
  const name = m && typeof m === 'object' ? (m as Record<string, unknown>).name : undefined;
  return typeof name === 'string' && /^[\w.-]{1,80}$/.test(name) ? name : undefined;
}

/**
 * The plugin folders Claude Code keeps for the user, each with the name its skills are prefixed with:
 * - every `installPath` in `<configDir>/plugins/installed_plugins.json` (`{version: 2, plugins: {"<plugin>@<marketplace>":
 *   [{scope, installPath, …}]}}`; a single object in place of the array is read too), named by its manifest, else by
 *   the key before the `@`;
 * - every folder with a manifest in `<configDir>/plugins/synced/<account>/`, the plugins claude.ai syncs, named by it.
 * Every scope is read (user, project, local), enabled or not: the reply's list decides which are there.
 */
export function pluginFolders(configDir: string): { name: string; dir: string }[] {
  const out: { name: string; dir: string }[] = [];
  const root = path.join(configDir, 'plugins');
  const installed = readJson(path.join(root, 'installed_plugins.json'));
  const plugins = installed && typeof installed === 'object' ? (installed as Record<string, unknown>).plugins : undefined;
  if (plugins && typeof plugins === 'object' && !Array.isArray(plugins)) {
    for (const [key, v] of Object.entries(plugins as Record<string, unknown>)) {
      for (const entry of Array.isArray(v) ? v : [v]) {
        const dir = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).installPath : undefined;
        if (typeof dir === 'string' && dir && out.length < MAX_PLUGINS) {
          const name = manifestName(dir) ?? key.split('@')[0];
          if (name) {
            out.push({ name, dir });
          }
        }
      }
    }
  }
  for (const account of subfolders(path.join(root, 'synced'))) {
    for (const folder of subfolders(path.join(root, 'synced', account))) {
      const dir = path.join(root, 'synced', account, folder);
      const name = out.length < MAX_PLUGINS ? manifestName(dir) : undefined;
      if (name) {
        out.push({ name, dir });
      }
    }
  }
  return out;
}

/** The user's plugins' skills, as Claude Code names them: `<plugin>:<folder>` for each folder in a plugin's `skills`. */
export function pluginSkills(configDir: string): string[] {
  const out = new Set<string>();
  for (const { name, dir } of pluginFolders(configDir)) {
    for (const skill of subfolders(path.join(dir, 'skills'))) {
      out.add(`${name}:${skill}`);
    }
  }
  return [...out];
}

/**
 * The names of the skills Claude Code finds for a folder by their folders: `.claude/skills/<name>` there, `skills/<name>`
 * under the config folder (CLAUDE_CONFIG_DIR, else ~/.claude), and the user's plugins' skills (pluginSkills). A
 * folder that cannot be read gives none.
 */
export function skillFolders(cwd: string, configDir: string): string[] {
  return [...subfolders(path.join(cwd, '.claude', 'skills')), ...subfolders(path.join(configDir, 'skills')), ...pluginSkills(configDir)];
}
