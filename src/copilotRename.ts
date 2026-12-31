// Renames a Copilot CLI session the way its interactive /rename leaves it: `name` and `user_named: true` in the
// session's workspace.yaml. Copilot CLI has no other way to rename a session from outside (docs/dev/copilot-chat.md,
// "Rename"). No VS Code imports here so it can be unit-tested with plain Node.

import { promises as fs } from 'fs';
import * as path from 'path';
import { endsBackgroundText } from './copilotBackground';

/** Thrown when Copilot CLI has the session open: it keeps its own copy of the name and would write it back. */
export class CopilotSessionOpenError extends Error {
  constructor(readonly pids: number[]) {
    super('Copilot CLI has this session open. Rename it there with /rename, or close it and try again.');
    this.name = 'CopilotSessionOpenError';
  }
}

/**
 * What Rename Session does about a Copilot CLI session's Chat here tab (SA-407). The tab's runtime holds the session
 * (its `inuse.<pid>.lock`) from the first message until the chat ends, so renaming it with the chat up would be refused
 * as open. An idle chat is ended first (`end`), as Continue in terminal does: the tab stays, and its next message starts
 * the chat again. One with something running in the background is asked about, since ending it stops that too (`ask`). A
 * chat in the middle of a reply is left alone and the rename refused (`refuse`). `none`: no chat holds the session.
 * `background`: what runs, by name.
 */
export function chatStepBeforeRename(chat: { holds: boolean; replying: boolean; background?: string }): 'none' | 'end' | 'ask' | 'refuse' {
  if (chat.replying) {
    return 'refuse';
  }
  return chat.holds ? (chat.background ? 'ask' : 'end') : 'none';
}

/** What Rename Session asks before it ends a chat with something running in the background. */
export const chatBackgroundRenameMessage = (title: string, background: string): string =>
  `Renaming "${title}" ends the chat in its Chat here tab.${endsBackgroundText(background)}`;

/** Why Rename Session refuses while Copilot replies in the session's Chat here tab. */
export const chatReplyingRenameMessage = (title: string): string =>
  `Copilot is replying in the Chat here tab with "${title}". Rename the session once the reply has finished, or stop it in that tab first.`;

/** A name as one line: runs of whitespace (newlines, tabs, U+2028) become one space. */
export const oneLineName = (name: string): string => name.replace(/\s+/g, ' ').trim();

/**
 * workspace.yaml's text with `name` set to `name` and `user_named: true`, every other line left as it was, in its
 * order and with its line endings. The name is written as a YAML double-quoted string, which takes JSON's escapes, so
 * a `: `, `#`, quote or leading `|` in it reads back as typed. A `name` written as a block or over several lines loses
 * its indented continuation lines along with its first. A file with no `name` or `user_named` gets them at the end.
 */
export function setCopilotSessionName(yaml: string, name: string): string {
  const value = oneLineName(name);
  if (!value) {
    throw new Error('The name is empty.');
  }
  const eol = yaml.includes('\r\n') ? '\r\n' : '\n';
  const lines = yaml === '' ? [] : yaml.split(/\r?\n/);
  // A final line break leaves an empty last element: keep it out of the way so a block `name` at the end can't take it.
  const finalBreak = lines.length > 1 && lines[lines.length - 1] === '';
  if (finalBreak) {
    lines.pop();
  }
  const nameLine = `name: ${JSON.stringify(value)}`;
  const namedLine = 'user_named: true';
  const nameAt = lines.findIndex((l) => /^name:(?:[ \t]|$)/.test(l));
  if (nameAt >= 0) {
    // Top-level keys start at column 0, so the indented (or blank) lines after `name:` belong to its value.
    let end = nameAt + 1;
    while (end < lines.length && (lines[end] === '' || /^[ \t]/.test(lines[end]))) {
      end++;
    }
    // Blank lines just before the next key are kept: they read as spacing, and dropping them would change more lines.
    while (end > nameAt + 1 && lines[end - 1] === '') {
      end--;
    }
    lines.splice(nameAt, end - nameAt, nameLine);
  }
  const namedAt = lines.findIndex((l) => /^user_named:(?:[ \t]|$)/.test(l));
  if (namedAt >= 0) {
    lines[namedAt] = namedLine;
  }
  if (nameAt < 0) {
    lines.push(nameLine);
  }
  if (namedAt < 0) {
    // Beside the name, as the CLI writes it.
    const at = lines.indexOf(nameLine);
    lines.splice(at + 1, 0, namedLine);
  }
  return lines.join(eol) + (finalBreak || yaml === '' ? eol : '');
}

/** Whether process `pid` is running; EPERM means it is, but belongs to someone else. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The pids of the live Copilot CLI processes that have the session in `dir` open: each holds an `inuse.<pid>.lock`
 * there while it runs. A lock left by one that crashed names a process that is gone, and does not count.
 */
export async function copilotSessionHolders(dir: string, isAlive: (pid: number) => boolean = processAlive): Promise<number[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  return names
    .map((n) => /^inuse\.(\d+)\.lock$/.exec(n))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => Number(m[1]))
    .filter((pid) => pid > 0 && isAlive(pid));
}

/**
 * The folder holding a Copilot CLI session's workspace.yaml, from its log's path, or undefined for an older flat
 * session (`session-state/<id>.jsonl`), which has no workspace.yaml and so no name to set.
 */
export function copilotSessionDir(logPath: string): string | undefined {
  return path.basename(logPath) === 'events.jsonl' ? path.dirname(logPath) : undefined;
}

/**
 * Renames the Copilot CLI session in `dir`. Refuses with CopilotSessionOpenError while Copilot CLI has it open. The
 * new file is written beside the old one and renamed over it, so nothing ever reads half a file; the locks are
 * checked again just before that rename.
 */
export async function renameCopilotSession(dir: string, name: string, isAlive: (pid: number) => boolean = processAlive): Promise<void> {
  const file = path.join(dir, 'workspace.yaml');
  const check = async () => {
    const pids = await copilotSessionHolders(dir, isAlive);
    if (pids.length) {
      throw new CopilotSessionOpenError(pids);
    }
  };
  await check();
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    throw new Error('This Copilot CLI session has no workspace.yaml, where Copilot CLI keeps its name.');
  }
  const next = setCopilotSessionName(text, name);
  if (next === text) {
    return;
  }
  const tmp = path.join(dir, `workspace.yaml.sessionsai-${process.pid}-${Date.now()}.tmp`);
  // Inside the try, so a write that fails halfway (disk full, no permission) leaves no partial temp file in Copilot
  // CLI's session folder.
  try {
    await fs.writeFile(tmp, next, 'utf8');
    if (process.platform !== 'win32') {
      // The renamed-over file would otherwise get the default mode, not the one Copilot CLI gave workspace.yaml.
      const { mode } = await fs.stat(file);
      await fs.chmod(tmp, mode & 0o7777);
    }
    await check();
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}
