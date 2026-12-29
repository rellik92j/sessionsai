// Compares src/copilotAgents.ts, which lists the custom agents of a folder for the agent step of a new Copilot CLI session,
// with what a real `copilot` lists (SA-676). Run it by hand when a new Copilot CLI is out. It is not part of the extension,
// of the tests or of a release.
//
//   npm run compile
//   node scripts/check-copilot-agents.mjs [--copilot <path of copilot or copilot.exe>] [--write]
//
// 1. The files of test/fixtures/copilot-agents/shapes.json: which ones load, and which of them are hidden? `--write` records
//    what this `copilot` says there, which is what the unit tests hold the reader to.
// 2. Folders: which parents count, which file wins, subfolders and linked folders. Are both lists the same, in any order?
//
// It asks Copilot CLI's SDK runtime for `session.agent.list` in throwaway folders, with COPILOT_HOME, COPILOT_CACHE_HOME and
// the home folder pointed there too. No message is sent, so no model is called and nothing is billed. Exits with 1 when the
// two disagree.

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { listCopilotAgents, parseCopilotAgent } = require('../out/copilotAgents.js');
const { CopilotRuntime, RUNTIME_ARGS } = require('../out/copilotRuntime.js');

const at = process.argv.indexOf('--copilot');
const copilot = at > 0 ? process.argv[at + 1] : 'copilot';
const shapesFile = fileURLToPath(new URL('../test/fixtures/copilot-agents/shapes.json', import.meta.url));
const shapes = JSON.parse(fs.readFileSync(shapesFile, 'utf8'));

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-agents-check-')));
const home = path.join(root, 'home');
const userDir = path.join(root, 'copilot', 'agents');
const links = [];

const write = (file, text = '---\ndescription: d\n---\nSay ok.\n') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
/** A linked folder: a junction on Windows, which needs no rights a symbolic link does. */
const link = (target, file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file, 'junction');
  links.push(file);
};
const git = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
};
const hidden = '---\ndescription: d\nuser-invocable: false\n---\n';
const broken = '---\ndescription: Use when: broken\n---\n';

/** The folders to start in, by what they check. */
function folders() {
  const gh = (dir, ...names) => names.forEach((n) => write(path.join(dir, '.github', 'agents', n)));
  const cl = (dir, ...names) => names.forEach((n) => write(path.join(dir, '.claude', 'agents', n)));
  const all = {};

  const files = path.join(home, 'shapes');
  git(files);
  shapes.files.forEach((f) => write(path.join(files, '.github', 'agents', `${f.name}.md`), f.text));
  all.shapes = files;

  write(path.join(userDir, 'mine.md'));
  write(path.join(userDir, 'both.md'));
  write(path.join(userDir, 'brokenmine.md'), broken);
  gh(home, 'at-home.md');
  cl(home, 'claude-at-home.md');
  cl(root, 'above-home.md');

  const repo = path.join(home, 'work', 'repo');
  git(repo);
  gh(path.join(home, 'work'), 'above-repo.md');
  gh(repo, 'both.md', 'top.md', 'brokenmine.md', 'x.md', 'x.agent.md', 'sub/nested.md', 'sub--nested.md', 'CASE.MD', 'case.md', '.dot.md', '.dot/in.md', 'node_modules/in.md', 'a b.md', 'y.Agent.md', 'z.agent.agent.md', 'readme.txt', '.md', '.agent.md');
  cl(repo, 'role.md', 'top.md', 'near.md');
  write(path.join(repo, '.github', 'agents', 'hid.md'), hidden);
  cl(repo, 'hid.md');
  gh(path.join(repo, 'pkg'), 'pkg.md');
  cl(path.join(repo, 'pkg'), 'near.md', 'pkg-role.md', 'top.md');
  all['repo'] = repo;
  all['a folder in a repo'] = path.join(repo, 'pkg');
  all['a folder in a repo with no agents'] = path.join(repo, 'pkg', 'src', 'deep');
  fs.mkdirSync(all['a folder in a repo with no agents'], { recursive: true });

  const tree = path.join(repo, 'trees', 'one');
  execFileSync('git', ['-C', repo, '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-q', '--allow-empty', '-m', 'x']);
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', tree]);
  cl(tree, 'tree.md');
  all['a worktree'] = tree;

  all['no repo, under home'] = path.join(home, 'loose', 'folder');
  gh(path.join(home, 'loose', 'folder'), 'loose.md');
  gh(path.join(home, 'loose'), 'loose-parent.md');
  all['home'] = home;
  all['no repo, outside home'] = path.join(root, 'outside', 'folder');
  gh(path.join(root, 'outside', 'folder'), 'outside.md');
  gh(path.join(root, 'outside'), 'outside-parent.md');

  const linked = path.join(home, 'linked');
  git(linked);
  gh(linked, 'plain.md');
  write(path.join(root, 'shared', 'in.md'));
  link(path.join(root, 'shared'), path.join(linked, '.github', 'agents', 'one'));
  link(path.join(root, 'shared'), path.join(linked, '.github', 'agents', 'two'));
  link(path.join(linked, '.github', 'agents'), path.join(linked, '.github', 'agents', 'loop'));
  link(path.join(root, 'shared'), path.join(linked, '.claude', 'agents'));
  let deep = path.join(linked, '.github', 'agents');
  for (let i = 1; i <= 12; i++) {
    deep = path.join(deep, `d${i}`);
  }
  write(path.join(deep, 'deep.md'));
  write(path.join(linked, '.github', 'agents', 'big.md'), `---\ndescription: d\n---\n${'x'.repeat(1024 * 1024 - 100)}`);
  write(path.join(linked, '.github', 'agents', 'toobig.md'), `---\ndescription: d\n---\n${'x'.repeat(2 * 1024 * 1024)}`);
  all['linked folders'] = linked;
  return all;
}

let bad = 0;
const differs = (what) => {
  bad++;
  console.log(`DIFFERS  ${what}`);
};
const lineOf = (a) => `${a.id} (${a.where}${a.hidden ? ', hidden' : ''})`;

async function main() {
  const starts = folders();
  const env = { ...process.env, HOME: home, USERPROFILE: home, COPILOT_HOME: path.dirname(userDir), COPILOT_CACHE_HOME: path.join(root, 'cache'), COPILOT_AUTO_UPDATE: 'false' };
  const child = spawn(copilot, RUNTIME_ARGS, { cwd: starts.repo, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const gone = new Promise((resolve) => child.once('close', resolve));
  const rt = new CopilotRuntime(child, { onEvent: () => {}, log: () => {} });
  child.stdout.on('data', (c) => rt.data(c));
  child.on('error', (err) => rt.closed(err.message));
  child.on('exit', () => rt.closed('Copilot CLI ended'));
  const timer = setTimeout(() => child.kill(), 180_000);
  try {
    const { version } = await rt.handshake();
    console.log(`Copilot CLI ${version}`);
    for (const [what, folder] of Object.entries(starts)) {
      const sessionId = randomUUID();
      await rt.request('session.create', { sessionId, workingDirectory: folder, enableConfigDiscovery: true });
      const { agents } = await rt.request('session.agent.list', { sessionId });
      // The reader leaves out a few rare shapes on purpose, marked `unread` in shapes.json.
      const unread = what === 'shapes' ? shapes.files.filter((f) => f.unread).map((f) => f.name) : [];
      const listed = agents.filter((a) => a.path).map((a) => ({ id: a.id, where: path.relative(root, a.path), hidden: a.userInvocable === false }));
      const theirs = listed.filter((a) => !unread.includes(a.id));
      const ours = (await listCopilotAgents(folder, userDir, home)).map((a) => ({ id: a.name, where: path.relative(root, a.filePath), hidden: !!a.hidden }));
      const [a, b] = [theirs, ours].map((l) => new Set(l.map(lineOf)));
      const only = [...[...a].filter((l) => !b.has(l)).map((l) => `only Copilot CLI: ${l}`), ...[...b].filter((l) => !a.has(l)).map((l) => `only SessionsAI: ${l}`)];
      console.log(`${only.length ? 'DIFFERS' : 'same   '}  ${what}: ${theirs.length} agents`);
      only.forEach((l) => console.log(`           ${l}`));
      bad += only.length;
      if (what === 'shapes') {
        const by = new Map(listed.map((t) => [t.id, t]));
        for (const f of shapes.files) {
          const says = by.has(f.name) ? (by.get(f.name).hidden ? 'hidden' : 'loads') : 'refused';
          if (process.argv.includes('--write')) {
            f.result = says;
          } else if (f.result !== says) {
            differs(`shapes.json has ${f.name} as ${f.result}; this Copilot CLI: ${says}`);
          }
          const read = parseCopilotAgent(f.text);
          if ((read ? (read.hidden ? 'hidden' : 'loads') : 'refused') !== (f.unread ? 'refused' : says)) {
            console.log(`           ${f.name}: ${JSON.stringify(f.text)}`);
          }
        }
        if (process.argv.includes('--write')) {
          shapes.copilotCli = version;
          fs.writeFileSync(shapesFile, `{\n  "copilotCli": ${JSON.stringify(version)},\n  "files": [\n${shapes.files.map((f) => `    ${JSON.stringify(f)}`).join(',\n')}\n  ]\n}\n`);
        }
      }
    }
    await rt.request('runtime.shutdown', {}).catch(() => {});
  } finally {
    clearTimeout(timer);
    const kill = setTimeout(() => child.kill(), 5000);
    await gone;
    clearTimeout(kill);
  }
}

try {
  await main();
} catch (err) {
  bad++;
  console.log(`Failed: ${err.message.split(root).join('<folder>')}`);
} finally {
  // The links first, so that nothing they lead to is removed through one.
  for (const file of links) {
    try {
      fs.rmdirSync(file);
    } catch {
      fs.rmSync(file, { force: true });
    }
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
console.log(bad ? `${bad} differences` : 'No differences');
process.exitCode = bad ? 1 : 0;
