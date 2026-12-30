// Answers, without starting Git again, the three things the agent vault's core asks it over and over about a vault that is
// in no repository (SA-699). Each open and each change of a vault asks for Git's version and for the vault's repository,
// and each write tries `git add -A`. For the item panel's tests that was over 1,700 processes, and two thirds of their
// time. Required before anything that loads the bundled core.
//
// Nothing is made up. The first time, Git is started and its answer kept, a refusal too, and the same question gets that
// answer again. It is the same question only with the same program, options, PATH and Git variables, and for the last two
// only while no folder from the vault's up has a `.git`. Everything else goes to Git each time, so in a vault with a
// history every commit and every read is a real one.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const real = childProcess.execFile;
const run = promisify(real);
const kept = new Map();

/** Whether Git could find a repository from `dir`: a folder from it up has a `.git`, or can't be looked in. */
function mayBeInRepo(dir) {
  try {
    for (let at = fs.realpathSync.native(dir); ; at = path.dirname(at)) {
      if (fs.lstatSync(path.join(at, '.git'), { throwIfNoEntry: false })) return true;
      if (at === path.dirname(at)) return false;
    }
  } catch {
    return true;
  }
}

/** What makes a question the same as an earlier one, or undefined for one that Git answers each time. */
function question(file, args, { cwd = process.cwd(), env = process.env, ...rest } = {}) {
  const asked = args.join(' ');
  if (!/(^|[\\/])git(\.exe)?$/i.test(file) || !['--version', 'rev-parse --show-toplevel', 'add -A'].includes(asked)) return undefined;
  const vars = Object.entries(env)
    .map(([name, value]) => [name.toUpperCase(), value])
    .filter(([name]) => /^(GIT_.*|PATH)$/.test(name))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  // One of these names a repository, wherever the vault is.
  if (asked !== '--version' && (mayBeInRepo(cwd) || vars.some(([name]) => REPO_VARS.includes(name)))) return undefined;
  // From a folder that is gone nothing starts.
  if (!fs.existsSync(cwd)) return undefined;
  return JSON.stringify([file, asked, vars, rest]);
}

childProcess.execFile = Object.assign((...args) => real(...args), {
  [promisify.custom]: (file, args, options) => {
    const key = question(file, args, options);
    if (key === undefined) return run(file, args, options);
    if (!kept.has(key)) {
      kept.set(key, run(file, args, options));
      // Git that could not be started gave no answer. One that ended has its exit code here.
      kept.get(key).catch((err) => typeof err.code === 'number' || kept.delete(key));
    }
    return kept.get(key);
  },
});

const { REPO_VARS } = require('../../out/vaultGitEnv');
