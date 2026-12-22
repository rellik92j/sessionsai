import type { classifyOpen } from '../vendor/vault/rules.cjs';

/**
 * Whether the agent vault's item panel (SA-435) may open a link's target, and if not, why. No vscode import.
 *
 * A URL goes to rules.cjs `classifyOpen` alone, so the schemes allowed are core's own `ALLOWED_EXTERNAL_SCHEMES`.
 * A `file` or `folder` path first meets SessionsAI's own guard, on every platform, then `classifyOpen`:
 * - a `:` anywhere but a leading drive letter is refused. That refuses NTFS stream names (`evil.exe::$DATA`,
 *   `evil.exe:$DATA`, `evil.exe:stream`), which run `evil.exe` when opened, whatever the pinned core release says
 *   about them (todo-vault v0.10.0's classifyOpen let them through; TV-71 fixed it in v0.11.0). It also refuses
 *   `\\?\` device paths and POSIX names with a colon, both rare in links;
 * - a relative path is refused: the panel has no folder to resolve it against;
 * - a network path (`\\server\share`, `//host/x`) is refused, as for prompt images: opening one reaches out to a
 *   machine the user did not pick.
 * The guard runs before classifyOpen, so its refusals never depend on the core release.
 */

export type OpenKind = 'external' | 'file' | 'folder';
export type OpenVerdict = { ok: true } | { ok: false; reason: string };

export interface OpenRules {
  classifyOpen: typeof classifyOpen;
}

/** SessionsAI's own refusal for a file or folder path, or undefined when the path passes to classifyOpen. */
export function pathGuard(value: string): string | undefined {
  const p = String(value ?? '');
  if (!p.trim()) {
    return 'The link has no path.';
  }
  const rest = /^[A-Za-z]:/.test(p) ? p.slice(2) : p;
  if (rest.includes(':')) {
    return `SessionsAI does not open ${p}: a path with a colon other than its drive letter's can name a hidden stream that runs a program.`;
  }
  if (/^[\\/]{2}/.test(p)) {
    return `SessionsAI does not open ${p}: it is a network path.`;
  }
  if (!(/^[A-Za-z]:[\\/]/.test(p) || /^\/(?![\\/])/.test(p))) {
    return `SessionsAI does not open ${p}: it is not an absolute path.`;
  }
  return undefined;
}

export function decideOpen(value: string, kind: OpenKind, rules: OpenRules): OpenVerdict {
  if (kind !== 'external') {
    const refused = pathGuard(value);
    if (refused) {
      return { ok: false, reason: refused };
    }
  }
  try {
    const d = rules.classifyOpen({ kind, value });
    return d.allowed ? { ok: true } : { ok: false, reason: d.reason };
  } catch (err) {
    return { ok: false, reason: `SessionsAI could not check ${value}: ${err instanceof Error ? err.message : String(err)}` };
  }
}
