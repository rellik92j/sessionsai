import * as childProcess from 'child_process';
import { readFileSync } from 'fs';
import Module = require('module');
import * as path from 'path';
import { promisify } from 'util';
import { compileFunction } from 'vm';

/**
 * Keeps the agent vault's Git commands to the vault's own folder (SA-554) and settings (SA-570). Core runs `git` with the
 * environment of the process it is in, so a variable that names another repository sends the vault's commits there, and
 * one Git set for another commit gives them its author and time. The variables are left out for those commands alone:
 * the extension host's `process.env` is every extension's, and is never changed.
 * No vscode import, so the tests run it as it is, and the server's launcher (vaultServerMain.ts) can use it.
 */

/**
 * Git's own variables that name a repository or a part of one. Most are from `git rev-parse --local-env-vars`;
 * `GIT_REFERENCE_BACKEND`, where refs are kept, isn't in that list. Git sets some for the editor it starts. With
 * `GIT_INDEX_FILE` the vault's commits replace that repository's index, and `GIT_CONFIG` is where a new vault's name and
 * email would be written.
 */
export const REPO_VARS: readonly string[] = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_REFERENCE_BACKEND',
];

/**
 * What Git sets for one command of its own, and the editor or hook that command starts gets too: the dates of the commit
 * being made, the settings given with `git -c`, and the mark of a push still being received, with which every commit
 * fails. Nobody sets these for all of their Git use: a fixed date would be on every commit.
 */
const COMMAND_VARS: readonly string[] = ['GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE', 'GIT_CONFIG_PARAMETERS', 'GIT_QUARANTINE_PATH'];
/** Git sets these two together with GIT_AUTHOR_DATE. Without it they are the user's own, for all of their commits. */
const AUTHOR_VARS: readonly string[] = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL'];

/** Windows ignores a name's case, and a copy of `process.env` keeps it. */
const plain = (name: string) => (process.platform === 'win32' ? name.toUpperCase() : name);

const without = (env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(plain(name))));

/** A copy of `env` without what Git set for a command of its own. An author the user set is kept. */
export function withoutCommandVars(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const gitSetAuthor = Object.keys(env).some((name) => plain(name) === 'GIT_AUTHOR_DATE');
  return without(env, gitSetAuthor ? [...COMMAND_VARS, ...AUTHOR_VARS] : COMMAND_VARS);
}

/** A copy of `env` for the vault's own Git commands: without REPO_VARS too. */
export const vaultGitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => withoutCommandVars(without(env, REPO_VARS));

/** `execFile`'s arguments with the environment the command gets put through `vaultGitEnv`. */
function onOwnRepo(args: unknown[]): unknown[] {
  const at = Array.isArray(args[1]) ? 2 : 1;
  const given = !!args[at] && typeof args[at] === 'object';
  const options = (given ? args[at] : {}) as childProcess.ExecFileOptions;
  return [...args.slice(0, at), { ...options, env: vaultGitEnv(options.env ?? process.env) }, ...args.slice(given ? at + 1 : at)];
}

type Loose = (...args: unknown[]) => unknown;

/** `child_process` as host.cjs gets it. Promisified, `execFile` answers `{ stdout, stderr }` only through its own hook. */
const ownRepoChildProcess = {
  ...childProcess,
  execFile: Object.assign((...args: unknown[]) => (childProcess.execFile as unknown as Loose)(...onOwnRepo(args)), {
    [promisify.custom]: (...args: unknown[]) => (promisify(childProcess.execFile) as unknown as Loose)(...onOwnRepo(args)),
  }),
};

const loaded = new Map<string, unknown>();

/**
 * What the CommonJS file `file` exports, as `require` would give it, except that its `execFile` runs with `vaultGitEnv`.
 * For the bundled host.cjs, which is one file and starts Git with nothing else (test/vaultGitEnv.test.js checks that of
 * each pin). Loaded once per file, and put in `require.cache` as `require` does.
 */
export function requireOnOwnRepo(file: string): unknown {
  if (!loaded.has(file)) {
    const own = Module.createRequire(file);
    const req = Object.assign((id: string) => (/^(node:)?child_process$/.test(id) ? ownRepoChildProcess : own(id)), own);
    const module = new Module(file);
    module.filename = file;
    const run = compileFunction(readFileSync(file, 'utf8'), ['exports', 'require', 'module', '__filename', '__dirname'], { filename: file });
    run.call(module.exports, module.exports, req, module, file, path.dirname(file));
    module.loaded = true;
    own.cache[file] ??= module;
    loaded.set(file, module.exports);
  }
  return loaded.get(file);
}
