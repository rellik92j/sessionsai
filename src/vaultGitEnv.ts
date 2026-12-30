import * as childProcess from 'child_process';
import { readFileSync } from 'fs';
import Module = require('module');
import * as path from 'path';
import { promisify } from 'util';
import { compileFunction, constants } from 'vm';
import { asAsked, programPath } from './programs';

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

/** A copy of `env` for the vault's own Git commands, and a worker's (SA-788): without REPO_VARS too. */
export const vaultGitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => withoutCommandVars(without(env, REPO_VARS));

/** The same for a terminal, which gets VS Code's variables by itself: null, which takes a variable out, for each one `vaultGitEnv` leaves out of `env`. */
export function terminalGitEnv(env: NodeJS.ProcessEnv): Record<string, null> {
  const kept = vaultGitEnv(env);
  return Object.fromEntries(Object.keys(env).filter((name) => !(name in kept)).map((name) => [name, null]));
}

type Loose = (...args: unknown[]) => unknown;

/**
 * `execFile`'s arguments with a program given by name found on the PATH, and the environment it gets put through
 * `vaultGitEnv`. `named` puts the name back in an error.
 */
function onOwnRepo([file, ...rest]: unknown[]): { args: unknown[]; named: <E>(err: E) => E } {
  const given = Array.isArray(rest[0]) ? (rest.shift() as string[]) : [];
  const options = (rest[0] && typeof rest[0] === 'object' ? rest.shift() : {}) as childProcess.ExecFileOptions;
  const name = String(file);
  const exe = /[\\/]/.test(name) ? name : programPath(name);
  const named = <E>(err: E): E => asAsked(err, [exe, ...given], [name, ...given]);
  const answers = rest.map((done) => (typeof done === 'function' ? (err: unknown, ...out: unknown[]) => (done as Loose)(named(err), ...out) : done));
  return { args: [exe, given, { ...options, env: vaultGitEnv(options.env ?? process.env) }, ...answers], named };
}

/** `child_process` as host.cjs and mcp-server.cjs get it. Promisified, `execFile` answers `{ stdout, stderr }` only through its own hook. */
const ownRepoChildProcess = {
  ...childProcess,
  execFile: Object.assign((...args: unknown[]) => (childProcess.execFile as unknown as Loose)(...onOwnRepo(args).args), {
    [promisify.custom]: (...all: unknown[]) => {
      const { args, named } = onOwnRepo(all);
      const running = (promisify(childProcess.execFile) as unknown as Loose)(...args) as childProcess.PromiseWithChild<unknown>;
      return Object.assign(running.catch((err) => Promise.reject(named(err))), { child: running.child });
    },
  }),
};

const loaded = new Map<string, unknown>();

/**
 * What the CommonJS file `file` exports, as `require` would give it, except that its `execFile` runs with `vaultGitEnv`
 * and finds Git as the rest of SessionsAI does (programs.ts). For the bundled host.cjs and mcp-server.cjs, which are one
 * file each and start Git with nothing else (test/vaultGitEnv.test.js checks that of each pin). Loaded once per file, and
 * put in `require.cache` as `require` does.
 */
export function requireOnOwnRepo(file: string): unknown {
  if (!loaded.has(file)) {
    const own = Module.createRequire(file);
    const req = Object.assign((id: string) => (/^(node:)?child_process$/.test(id) ? ownRepoChildProcess : own(id)), own);
    const module = new Module(file);
    module.filename = file;
    const run = compileFunction(readFileSync(file, 'utf8'), ['exports', 'require', 'module', '__filename', '__dirname'], {
      filename: file,
      // The server has an `import()` of its own, which fails without this.
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    run.call(module.exports, module.exports, req, module, file, path.dirname(file));
    module.loaded = true;
    own.cache[file] ??= module;
    loaded.set(file, module.exports);
  }
  return loaded.get(file);
}
