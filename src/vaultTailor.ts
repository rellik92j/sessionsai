import * as fs from 'fs/promises';
import * as path from 'path';
import { AGENT_TEMPLATES_PATH, list, ROLES, wayParts } from './vaultAgents';

/**
 * Tailor Agents with Claude (SA-867): which agents of a folder a Claude Code session can fit to how the user works, and
 * what it is asked. The one part it may change is the one named "How work is done here" (`wayParts`). Reads only: every
 * change is made in that session. The command is vaultTailorCommand.ts's. No vscode import, so the tests run it as it is.
 */

/** What Add Agents wrote before the part had a heading of its own (SA-863). */
const FIRST_TEMPLATE = /^<!-- SessionsAI agent roles, template 1\. /m;

export interface Tailorable {
  /** The files that have the part. */
  files: string[];
  /** Why the others that are there are left out, in words; '' for none. */
  leftOut: string;
}

/** The agents in `dir` that can be tailored, or why there are none. `none`: Add Agents would help. */
export async function readAgents(dir: string): Promise<Tailorable | { refused: string; none?: true }> {
  const found: Record<'part' | 'twice' | 'older' | 'own', string[]> = { part: [], twice: [], older: [], own: [] };
  for (const role of ROLES) {
    const name = `${role}.md`;
    let text: string;
    try {
      text = await fs.readFile(path.join(dir, name), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw err;
    }
    const parts = wayParts(text).length;
    found[parts === 1 ? 'part' : parts ? 'twice' : FIRST_TEMPLATE.test(text) ? 'older' : 'own'].push(name);
  }
  const { part, twice, older, own } = found;
  if (older.length) {
    const one = older.length === 1;
    const newer = [...part, ...twice];
    return {
      refused:
        `${list(older)} ${one ? 'is' : 'are'} of the first kind SessionsAI wrote, with how work is done mixed in all through, so there is no one part for Claude to fit. ` +
        (newer.length ? `${list(newer)} ${newer.length === 1 ? 'has' : 'have'} such a part, but the agents must all say the same about how work is done. ` : '') +
        `Rename ${one ? 'it so that it no longer ends' : 'them so that they no longer end'} in .md, such as ${older[0]}.old, which keeps your own lines. Then run Add Agents to a Repo… for ${one ? 'a new one' : 'new ones'}, and tailor ${one && !newer.length ? 'that' : 'those'}.`,
    };
  }
  const why = [
    ...(own.length ? [`${list(own)} ${own.length === 1 ? 'has' : 'have'} no part named "How work is done here", and that part is all Claude may change.`] : []),
    ...(twice.length ? [`${list(twice)} ${twice.length === 1 ? 'has' : 'have'} the heading "How work is done here" more than once, so it isn't clear which part Claude may change.`] : []),
  ].join(' ');
  if (part.length) {
    return { files: part, leftOut: why };
  }
  return why ? { refused: why } : { refused: `There are no agents to tailor: ${dir} has no worker.md, reviewer.md or orchestrator.md.`, none: true };
}

/** The first message of the session: the packaged text, naming `files`. */
export async function tailorPrompt(extensionRoot: string, files: readonly string[]): Promise<string> {
  const text = await fs.readFile(path.join(extensionRoot, AGENT_TEMPLATES_PATH, 'tailor', 'tailor.md'), 'utf8');
  return text.replace(/\r\n/g, '\n').trimEnd().replace('{{FILES}}', list(files.map((f) => `\`${f}\``)));
}
