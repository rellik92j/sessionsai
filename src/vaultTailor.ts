import * as fs from 'fs/promises';
import * as path from 'path';
import { AGENT_TEMPLATES_PATH, list, Role, ROLES, wayParts } from './vaultAgents';

/**
 * Tailor Agents with Claude (SA-867): which agents of a folder a Claude Code session can fit to how the user works, and
 * what it is asked. The one part it may change is the one named "How work is done here" (`wayParts`). Agents from before
 * that part are changed over first (SA-872, vaultChangeover.ts). Reads only. The command is vaultTailorCommand.ts's. No vscode import, so the tests run it as it is.
 */

/** What Add Agents wrote before the part had a heading of its own (SA-863). */
const FIRST_TEMPLATE = /^<!-- SessionsAI agent roles, template 1\. /m;

export interface Tailorable {
  /** The files that have the part. */
  files: string[];
  /** Why the others that are there are left out, in words; '' for none. */
  leftOut: string;
}

/** An agent of template 1, as it is on disk. */
export interface OlderAgent {
  role: Role;
  bytes: Buffer;
  text: string;
}

/** Agents of template 1, with none of today's kind among the three roles. */
export interface Older {
  older: OlderAgent[];
  /** The roles whose file is the user's own. */
  own: Role[];
}

/** Why no agent can be tailored. `none`: Add Agents would help. `mixed`: the ones of template 1, where others have the part. */
export interface NotTailorable {
  refused: string;
  none?: true;
  mixed?: Role[];
}

/** The agents in `dir` that can be tailored, or changed over first, or why there are none. */
export async function readAgents(dir: string): Promise<Tailorable | Older | NotTailorable> {
  const found: Record<'part' | 'twice' | 'own', string[]> = { part: [], twice: [], own: [] };
  const old: OlderAgent[] = [];
  for (const role of ROLES) {
    const name = `${role}.md`;
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(path.join(dir, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw err;
    }
    const text = bytes.toString('utf8');
    const parts = wayParts(text).length;
    if (!parts && FIRST_TEMPLATE.test(text)) {
      old.push({ role, bytes, text });
    } else {
      found[parts === 1 ? 'part' : parts ? 'twice' : 'own'].push(name);
    }
  }
  const { part, twice, own } = found;
  if (old.length) {
    const newer = [...part, ...twice];
    if (!newer.length) {
      return { older: old, own: ROLES.filter((r) => own.includes(`${r}.md`)) };
    }
    const older = old.map((o) => `${o.role}.md`);
    const one = older.length === 1;
    return {
      mixed: old.map((o) => o.role),
      refused:
        `${list(older)} ${one ? 'is' : 'are'} of the first kind SessionsAI wrote, with how work is done mixed in all through. ` +
        `${list(newer)} ${newer.length === 1 ? 'has' : 'have'} a part of its own for that, and the agents must all say the same about it. ` +
        `Rename ${one ? 'it so that it no longer ends' : 'them so that they no longer end'} in .md, such as ${older[0]}.old, which keeps your own lines. Then run Add Agents to a Repo… for ${one ? 'a new one' : 'new ones'}, and tailor those.`,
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

/** The first message of a session on agents that have the part: the packaged text, naming `files`. */
export async function tailorPrompt(extensionRoot: string, files: readonly string[]): Promise<string> {
  const text = await fs.readFile(path.join(extensionRoot, AGENT_TEMPLATES_PATH, 'tailor', 'tailor.md'), 'utf8');
  return text.replace(/\r\n/g, '\n').trimEnd().replace('{{DIR}}', '.claude/agents/').replace('{{FILES}}', list(files.map((f) => `\`${f}\``)));
}
