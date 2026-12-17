// A stand-in for the GitHub CLI, for the end-to-end tests only (docs/dev/e2e.md). The extension runs it instead of
// `gh` only when SESSIONSAI_E2E_GH names this file, to ask whether a worker worktree's branch has an open pull request
// (SA-459). It answers `pr list --head <branch> ...` with one open PR when the branch is listed in the JSON file that
// SESSIONSAI_E2E_GH_OPEN names (a scenario writes it), and with none otherwise. Anything else fails, as gh does for a
// command it doesn't know. Each call is noted as a `gh` line in the events file (SESSIONSAI_E2E_EVENTS).

import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const eventsFile = process.env.SESSIONSAI_E2E_EVENTS;
const record = (event) => {
  if (eventsFile) appendFileSync(eventsFile, JSON.stringify({ t: Date.now(), ...event }) + '\n');
};

const openFile = process.env.SESSIONSAI_E2E_GH_OPEN;
let open = [];
try {
  open = openFile && existsSync(openFile) ? JSON.parse(readFileSync(openFile, 'utf8')) : [];
} catch {
  open = [];
}

if (args[0] === 'pr' && args[1] === 'list' && args.includes('--head')) {
  const branch = args[args.indexOf('--head') + 1];
  const hit = open.includes(branch);
  record({ event: 'gh', args, cwd: process.cwd(), open: hit });
  process.stdout.write(JSON.stringify(hit ? [{ number: 1 }] : []) + '\n');
} else {
  record({ event: 'gh', args, cwd: process.cwd(), unknown: true });
  process.stderr.write(`unknown command for the stand-in gh: ${args.join(' ')}\n`);
  process.exit(1);
}
