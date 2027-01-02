// The end-to-end harness: an isolated VS Code with this extension, driven by Playwright, with a stand-in claude behind
// the transcript view's chat. See docs/dev/e2e.md for how to run it and how to write a scenario.
//
// Isolation: a VS Code downloaded once into a shared folder outside the checkout (see cacheDir), a throwaway user-data and extensions folder, a throwaway
// CLAUDE_CONFIG_DIR holding synthetic sessions, and settings that point every source of sessions into that sandbox.
// VS Code runs in portable mode on the sandbox folder (vscodeEnv), so it leaves the taskbar's list, the vscode: link
// handler and ~/.vscode-shared alone. Its built-in Copilot code gets a state folder in the sandbox too, not ~/.copilot.
// realProfileCheck looks at both after each run.
// The user's own VS Code, settings and ~/.claude are never read or written, and the real claude CLI is never run: the
// chat starts the stand-in (SESSIONSAI_E2E_CLAUDE) and Resume's terminal runs a stub that only records it was called.

import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const OUT = path.join(ROOT, '.e2e-out');
const STAND_IN = path.join(ROOT, 'test', 'e2e', 'stand-in-claude.mjs');
/** Stands in for one Copilot CLI turn in Chat here (SESSIONSAI_E2E_COPILOT). */
const STAND_IN_COPILOT = path.join(ROOT, 'test', 'e2e', 'stand-in-copilot.mjs');
/** Stands in for gh when a worker worktree's branch is checked for an open PR (SESSIONSAI_E2E_GH, SA-459). */
const STAND_IN_GH = path.join(ROOT, 'test', 'e2e', 'stand-in-gh.mjs');
/** Stands in for the Claude Code extension, so "Open in Claude Code Chat" is offered; it only records being asked. */
const CLAUDE_CODE_STUB = path.join(ROOT, 'test', 'e2e', 'claude-code-stub');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * What resetWorkbench runs, bound in the sandbox's keybindings.json to a key no scenario presses. The key is written
 * once as VS Code reads it and once as Playwright presses it.
 *
 * Close All Editor Groups keeps one group, and when that group held a terminal editor VS Code has locked it
 * (`workbench.editor.autoLockGroups`), so the next editor a scenario opened went into a new group beside an empty
 * locked one (SA-272). Unlocking the group that is left, in the same key, gives every scenario the single unlocked
 * group it gets when it runs alone. `runCommands` runs the two in order, waiting for the close (and any Don't Save
 * question) before the unlock.
 *
 * Then the panel: `terminal-round-trip` moves its terminal there, and when it failed the terminal stayed, over the lower
 * part of the editor area, for the scenarios after it (SA-854). Closing the editors does not reach it, so its terminals
 * are ended and the panel closed.
 */
const RESET_COMMAND = 'runCommands';
const RESET_ARGS = {
  commands: ['workbench.action.closeAllGroups', 'workbench.action.unlockEditorGroup', 'workbench.action.terminal.killAll', 'workbench.action.closePanel'],
};
const RESET_KEY = 'ctrl+alt+shift+f12';
const RESET_PRESS = 'Control+Alt+Shift+F12';

/** Claude Code's folder name for a project: every character that is not a letter or digit becomes '-'. */
export const projectDirName = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** A synthetic session id; `n` keeps them apart. */
export const sessionIdFor = (n) => `e2e00000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * The sandbox: folders, synthetic sessions, the terminal stub and the VS Code settings. `sessions` is a list of
 * { id, prompt, log?, files? } and each becomes a two-record log (the prompt and a short reply) dated a day ago, so the
 * chat's "written moments ago" guard does not fire. A session with `log` ({ id, cwd }) => text gets that log instead,
 * and `files` ({ id, cwd }) => { 'path/relative/to/the/project/folder': text } adds files beside its log, the default
 * one or its own. A session with
 * `source: 'copilot-cli'` is a GitHub Copilot CLI session instead, in the sandbox's COPILOT_HOME: its `log` is the
 * events.jsonl text and its `files` are relative to the session's own folder.
 */
export function makeSandbox(sessions) {
  const root = sandboxRoot();
  mkdirSync(root, { recursive: true });
  pruneSandboxes(root);
  const dir = mkdtempSync(path.join(root, 'run-'));
  const s = {
    dir,
    userData: path.join(dir, 'user-data'),
    extensions: path.join(dir, 'extensions'),
    claudeConfig: path.join(dir, 'claude-config'),
    copilot: path.join(dir, 'copilot'),
    // XDG_STATE_HOME, where VS Code 1.131 and older keep a `.copilot` folder of their own (see vscodeEnv).
    xdgState: path.join(dir, 'xdg-state'),
    vscodeUser: path.join(dir, 'vscode-user'),
    work: path.join(dir, 'work', 'demo'),
    bin: path.join(dir, 'bin'),
    events: path.join(dir, 'events.jsonl'),
    // The branches the stand-in gh says have an open PR: a JSON list a scenario writes (SA-459).
    ghOpen: path.join(dir, 'gh-open-prs.json'),
    // Stands in for the system's managed settings folder (SA-236): empty, so there are none, unless a scenario writes one.
    managed: path.join(dir, 'managed-settings'),
  };
  // Claude Code's registry of running processes, one <pid>.json each; scenarios write synthetic ones here.
  s.registry = path.join(s.claudeConfig, 'sessions');
  for (const d of [s.userData, s.extensions, s.claudeConfig, s.copilot, s.xdgState, s.vscodeUser, s.work, s.bin, s.registry]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(s.events, '');
  const projectDir = path.join(s.claudeConfig, 'projects', projectDirName(s.work));
  mkdirSync(projectDir, { recursive: true });
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  for (const { id, prompt, log, files, source } of sessions) {
    if (source === 'copilot-cli') {
      // A GitHub Copilot CLI session: session-state/<id>/events.jsonl with workspace.yaml beside it.
      const dir = path.join(s.copilot, 'session-state', id);
      mkdirSync(dir, { recursive: true });
      const at = (ms) => new Date(dayAgo + ms).toISOString();
      const records = [
        { type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: s.work } }, id: `${id.slice(0, 8)}-c1`, timestamp: at(0), parentId: null },
        { type: 'user.message', data: { content: prompt, transformedContent: prompt }, id: `${id.slice(0, 8)}-c2`, timestamp: at(1000), parentId: `${id.slice(0, 8)}-c1` },
        { type: 'assistant.message', data: { messageId: `${id.slice(0, 8)}-m1`, model: 'copilot-stand-in', content: 'Ready when you are.', toolRequests: [] }, id: `${id.slice(0, 8)}-c3`, timestamp: at(2000), parentId: `${id.slice(0, 8)}-c2` },
      ];
      const file = path.join(dir, 'events.jsonl');
      // `log` gives the events.jsonl text, and `files` more files in the session's folder (a workspace.yaml of its own).
      writeFileSync(file, log ? log({ id, cwd: s.work }) : records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${s.work}\ncreated_at: ${at(0)}\nupdated_at: ${at(2000)}\n`);
      for (const [rel, text] of Object.entries(files ? files({ id, cwd: s.work }) : {})) {
        mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        writeFileSync(path.join(dir, rel), text);
      }
      utimesSync(file, new Date(dayAgo), new Date(dayAgo));
      continue;
    }
    // `files` are more files next to the session's log (subagent runs), whether the log is the scenario's or the default.
    for (const [rel, text] of Object.entries(files ? files({ id, cwd: s.work }) : {})) {
      mkdirSync(path.dirname(path.join(projectDir, rel)), { recursive: true });
      writeFileSync(path.join(projectDir, rel), text);
    }
    if (log) {
      // A scenario that needs a log of its own shape builds it.
      const file = path.join(projectDir, `${id}.jsonl`);
      writeFileSync(file, log({ id, cwd: s.work }));
      utimesSync(file, new Date(dayAgo), new Date(dayAgo));
      continue;
    }
    const common = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: s.work, sessionId: id, version: '2.1.332', gitBranch: 'main' };
    const u1 = `${id.slice(0, 8)}-0000-4000-8000-000000000001`;
    const u2 = `${id.slice(0, 8)}-0000-4000-8000-000000000002`;
    const records = [
      { parentUuid: null, ...common, type: 'user', message: { role: 'user', content: prompt }, uuid: u1, timestamp: new Date(dayAgo).toISOString() },
      {
        parentUuid: u1,
        ...common,
        type: 'assistant',
        message: { model: 'claude-stand-in', id: `msg_seed_${id.slice(-4)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Ready when you are.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 5 } },
        uuid: u2,
        timestamp: new Date(dayAgo + 2000).toISOString(),
      },
    ];
    const file = path.join(projectDir, `${id}.jsonl`);
    writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    utimesSync(file, new Date(dayAgo), new Date(dayAgo));
  }
  // Resume runs `<claudeCommand> --resume <id>` in a terminal, and Continue, Send and New session start the command as
  // the terminal's own process with their arguments. This stub stands in for claude there: it records the call (the
  // arguments one by one, so a multi-line handoff arrives whole, and the folder it started in) in the events file and
  // does nothing else. It is a Node script, because a .cmd file cannot take a multi-line argument.
  //
  // While the file s.terminalStayUp exists (withTerminalStayingUp), a run with --resume stays up instead, as Claude
  // Code at its prompt would, for Continue in terminal's round trip (SA-218): it lists itself in the sandbox's registry
  // of live sessions (status idle; a scenario rewrites the file to make it busy) and records `terminal-up` with its pid.
  // Each line typed into it is a `terminal-input` event, and `/exit` records `terminal-exit`, takes its registry file
  // away and exits 0. Every other scenario never makes that file, so its stub exits at once as before.
  const stubScript = path.join(s.bin, 'terminal-stub.mjs');
  s.terminalStayUp = path.join(s.bin, 'terminal-stay-up');
  writeFileSync(
    stubScript,
    `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';\n` +
      `const argv = process.argv.slice(2);\n` +
      `const record = (e) => appendFileSync(${JSON.stringify(s.events)}, JSON.stringify({ t: Date.now(), ...e }) + '\\n');\n` +
      // The agent vault server's config file, read as the command starts: Claude Code's `--mcp-config <file>` (SA-430),
      // or Copilot CLI's `--additional-mcp-config @<file>` (SA-431), noted with the flag it came in.
      `const mcpFlag = ['--mcp-config', '--additional-mcp-config'].find((f) => argv.includes(f));\n` +
      `const mcpAt = mcpFlag ? argv.indexOf(mcpFlag) : -1;\n` +
      `let mcpConfig;\n` +
      `if (mcpAt >= 0) { const raw = argv[mcpAt + 1] ?? ''; const file = mcpFlag === '--additional-mcp-config' ? raw.replace(/^@/, '') : raw; try { const c = JSON.parse(readFileSync(file, 'utf8')); mcpConfig = { flag: mcpFlag, raw, file, servers: Object.keys(c.mcpServers ?? {}), agentVault: c.mcpServers?.['agent-vault'] }; } catch (err) { mcpConfig = { flag: mcpFlag, raw, file, error: err.message }; } }\n` +
      // And the folders a Copilot CLI would read instructions from, if any (SA-523).
      `const instructionsDirs = process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS;\n` +
      `record({ event: 'terminal-resume', args: argv.join(' '), argv, cwd: process.cwd(), ...(mcpConfig ? { mcpConfig } : {}), ...(instructionsDirs === undefined ? {} : { instructionsDirs }), copilotHome: process.env.COPILOT_HOME });\n` +
      `console.log('stand-in claude terminal', argv.join(' ').slice(0, 200));\n` +
      `const resumeAt = argv.indexOf('--resume');\n` +
      `if (resumeAt >= 0 && existsSync(${JSON.stringify(s.terminalStayUp)})) {\n` +
      `  const session = argv[resumeAt + 1];\n` +
      `  const entry = ${JSON.stringify(s.registry)} + '/' + process.pid + '.json';\n` +
      `  writeFileSync(entry, JSON.stringify({ pid: process.pid, sessionId: session, cwd: process.cwd(), startedAt: Date.now(), kind: 'interactive', entrypoint: 'cli', status: 'idle', updatedAt: Date.now() }));\n` +
      `  process.on('exit', () => rmSync(entry, { force: true }));\n` +
      `  record({ event: 'terminal-up', session, pid: process.pid, entry });\n` +
      `  console.log('stand-in claude is at its prompt; type /exit to leave');\n` +
      `  if (process.stdin.isTTY) process.stdin.setRawMode(true);\n` +
      `  process.stdin.setEncoding('utf8');\n` +
      `  let line = '';\n` +
      `  process.stdin.on('data', (d) => {\n` +
      `    for (const ch of d) {\n` +
      `      if (ch === '\\u0003') process.exit(130);\n` +
      `      if (ch !== '\\r' && ch !== '\\n') { line += ch; continue; }\n` +
      `      if (!line) continue;\n` +
      `      record({ event: 'terminal-input', session, text: line });\n` +
      `      if (line.trim() === '/exit') { record({ event: 'terminal-exit', session }); process.exit(0); }\n` +
      `      line = '';\n` +
      `    }\n` +
      `  });\n` +
      `}\n`,
  );
  if (process.platform === 'win32') {
    // Windows cannot run a script as a program, so the command is a copy of node.exe next to it (a hard link when the
    // volume allows) followed by the script. claudeCommand is split on whitespace unless it is a path that exists, so
    // neither path may contain a space (the sandbox is under %LOCALAPPDATA%, which does not; see sandboxRoot).
    const exe = path.join(s.bin, 'claude-terminal.exe');
    try {
      linkSync(process.execPath, exe);
    } catch {
      copyFileSync(process.execPath, exe);
    }
    s.terminalStub = `${exe} ${stubScript}`;
  } else {
    s.terminalStub = path.join(s.bin, 'claude-terminal');
    writeFileSync(s.terminalStub, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`, { mode: 0o755 });
  }
  const settings = {
    // Modals and menus drawn in the page, so Playwright can see and click them.
    'window.dialogStyle': 'custom',
    'window.titleBarStyle': 'custom',
    'window.menuStyle': 'custom',
    'window.restoreWindows': 'none',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'workbench.enableExperiments': false,
    'security.workspace.trust.enabled': false,
    'update.mode': 'none',
    'extensions.autoCheckUpdates': false,
    'extensions.autoUpdate': false,
    'telemetry.telemetryLevel': 'off',
    'git.enabled': false,
    'chat.disableAIFeatures': true,
    'terminal.integrated.defaultProfile.windows': 'Command Prompt',
    // resetWorkbench closes the terminals scenarios leave open, with no "terminate the process?" question, and its key
    // reaches the workbench even while a terminal has focus.
    'terminal.integrated.confirmOnKill': 'never',
    'terminal.integrated.commandsToSkipShell': [RESET_COMMAND],
    // Every source of sessions points into the sandbox.
    'claudeSessions.projectsDir': path.join(s.claudeConfig, 'projects'),
    // Copilot CLI sessions are listed only when a scenario has one, so the others see the sidebar as before.
    'claudeSessions.sources': sessions.some((x) => x.source === 'copilot-cli') ? ['claude', 'copilot-cli'] : ['claude'],
    'claudeSessions.copilotDir': s.copilot,
    'claudeSessions.vscodeUserDir': s.vscodeUser,
    'claudeSessions.claudeCommand': s.terminalStub,
    // Resume of a Copilot CLI session runs `<copilotCommand> --resume <id>`: the same recording stub.
    'claudeSessions.copilotCommand': s.terminalStub,
    // The transcript's Resume and Open in chat buttons keep the tab open, so a scenario can see what is left in it.
    'claudeSessions.closeTranscriptOnResume': false,
    // Chat here's editor context (SA-345) is off, so a file or diff an earlier scenario opened never adds a block to a
    // later scenario's message. `chat-editor-context` turns it on for itself.
    'claudeSessions.chatEditorContext': false,
  };
  mkdirSync(path.join(s.userData, 'User'), { recursive: true });
  writeFileSync(path.join(s.userData, 'User', 'settings.json'), JSON.stringify(settings, null, 2));
  writeFileSync(path.join(s.userData, 'User', 'keybindings.json'), JSON.stringify([{ key: RESET_KEY, command: RESET_COMMAND, args: RESET_ARGS }], null, 2));
  return s;
}

/**
 * The environment VS Code starts with: this process's, minus anything that would tie it to a running VS Code, and with
 * portable mode on. `--user-data-dir` alone does not keep a VS Code to itself: at every start it also rewrites the
 * taskbar's jump list and the `vscode:` link handler with its own exe and no `--user-data-dir`, and keeps its recent
 * folders in `~/.vscode-shared`. A click on either then opened the test copy on the user's real profile (SA-574). In
 * portable mode it does neither, and keeps that shared data, argv.json and the user data under the folder named here.
 *
 * VS Code's built-in Copilot extension notes each Copilot CLI session it finds in `session-state/<id>` and
 * `vscode.session.metadata.cache.json` of the Copilot folder. From 1.132 that folder is COPILOT_HOME. Up to 1.131 it is
 * `.copilot` in XDG_STATE_HOME, or in the home folder without one, while the sessions are still read from COPILOT_HOME:
 * a run on 1.123.0 wrote the scenarios' sessions into the user's own ~/.copilot (SA-726). So both are set.
 */
export function vscodeEnv(s) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    // COPILOT_CUSTOM_INSTRUCTIONS_DIRS is the developer's own Copilot CLI instructions, which a scenario checks the
    // extension's go after (SA-523). The two folders are set below, and Windows would keep one in another letter case.
    // The last one Claude Code sets for the commands it runs, and a VS Code that a person starts doesn't have it.
    if (!/^(VSCODE_|ELECTRON_|(COPILOT_CUSTOM_INSTRUCTIONS_DIRS|COPILOT_HOME|XDG_STATE_HOME|NoDefaultCurrentDirectoryInExePath)$)/i.test(k)) env[k] = v;
  }
  return {
    ...env,
    // VS Code reads `<this>/user-data`, which is s.userData, and goes on using it over --user-data-dir.
    VSCODE_PORTABLE: s.dir,
    CLAUDE_CONFIG_DIR: s.claudeConfig,
    COPILOT_HOME: s.copilot,
    XDG_STATE_HOME: s.xdgState,
    SESSIONSAI_E2E_CLAUDE: STAND_IN,
    SESSIONSAI_E2E_COPILOT: STAND_IN_COPILOT,
    SESSIONSAI_E2E_GH: STAND_IN_GH,
    SESSIONSAI_E2E_GH_OPEN: s.ghOpen,
    SESSIONSAI_E2E_EVENTS: s.events,
    // Reveal Log appends a `reveal-log` line here instead of opening the system's file manager.
    SESSIONSAI_E2E_REVEAL: s.events,
    // The agent vault's item panel appends a `vault-open-external` line here instead of opening a URL (SA-435).
    SESSIONSAI_E2E_OPEN_EXTERNAL: s.events,
    // The extension reads managed settings here instead of the system's folder; the folder is not made until a
    // scenario writes one, so the others have none, as before.
    SESSIONSAI_E2E_MANAGED_SETTINGS: s.managed,
    // A number of milliseconds the Copilot skill list's clock runs ahead by, when a scenario writes this file (SA-404).
    SESSIONSAI_E2E_SKILLS_CLOCK: path.join(s.copilot, 'e2e-skills-clock'),
  };
}

/** The e2e suite's own folder outside every checkout: `%LOCALAPPDATA%\sessionsai-e2e` on Windows, `~/.cache/sessionsai-e2e` elsewhere. */
function e2eHome() {
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local') : path.join(os.homedir(), '.cache');
  return path.join(base, 'sessionsai-e2e');
}

/**
 * Where the downloaded VS Code lives: one folder shared by every checkout and worktree, outside all of them (about
 * 1 GB, and its deep paths break `git worktree remove` on Windows when it sits inside one). SESSIONSAI_E2E_CACHE
 * overrides it.
 */
export function cacheDir() {
  if (process.env.SESSIONSAI_E2E_CACHE) return path.resolve(process.env.SESSIONSAI_E2E_CACHE);
  return path.join(e2eHome(), 'vscode');
}

/**
 * Where each run's sandbox is made, beside the VS Code download. Not the temp folder: the seeded logs are back-dated by
 * days to weeks, and Windows' temp cleanup (Storage Sense's "delete temporary files my apps aren't using") deletes
 * files in %TEMP% that old, so a full run once lost its 9- and 40-day-old logs midway and a dozen sidebar and overview
 * scenarios failed (SA-182). The path must contain no space (see the terminal stub in makeSandbox).
 */
export function sandboxRoot() {
  return path.join(e2eHome(), 'sandboxes');
}

/** A sandbox folder untouched this long belongs to a run that died, or to an E2E_KEEP run, and is removed. */
const SANDBOX_STALE_MS = 24 * 3600 * 1000;

/**
 * Removes sandboxes left by earlier runs: a run removes its own when it ends, but one that crashed or was killed, or
 * kept with E2E_KEEP, stays, and outside the temp folder nothing else clears it. Only folders a day old go, so a run
 * going on in another worktree keeps its sandbox.
 */
function pruneSandboxes(root) {
  for (const name of readdirSync(root)) {
    if (!name.startsWith('run-')) continue;
    const dir = path.join(root, name);
    try {
      if (Date.now() - statSync(dir).mtimeMs > SANDBOX_STALE_MS) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Held open or removed by another run at the same moment: left for next time.
    }
  }
}

/** The folders a sandbox's seeded sessions are in: Claude Code's projects, Copilot CLI's session-state and VS Code Chat's user folder. */
const seededDirs = (s) => [path.join(s.claudeConfig, 'projects'), path.join(s.copilot, 'session-state'), s.vscodeUser];

/** Every file under the seeded sessions' folders, as the runner records them before VS Code starts. */
export function seededFiles(s) {
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) files.push(p);
    }
  };
  for (const d of seededDirs(s)) walk(d);
  return files;
}

const LOCK_STALE_MS = 60_000;
const LOCK_BEAT_MS = 10_000;

/**
 * Runs `fn` while holding a lock on the cache folder, so two runs (two worktrees) never unpack into the same folder
 * at once: @vscode/test-electron unpacks in place and marks it complete only at the end, with no lock of its own. The
 * lock is a folder whose mtime is refreshed while it is held; one not refreshed for a minute belongs to a run that
 * died, and is taken over.
 */
export async function withCacheLock(dir, fn) {
  mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, '.lock');
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        continue; // released between the two calls
      }
      if (age > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      else await sleep(500);
    }
  }
  const beat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lock, now, now);
    } catch {}
  }, LOCK_BEAT_MS);
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Why the harness will not start VS Code `version`, or null. One older than the extension supports would not load it,
 * and where such a version writes was never checked (SA-726). A name (`stable`, `insiders`) or a commit is let through.
 */
export function versionRefusal(version) {
  const { engines } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const oldest = /\d+\.\d+\.\d+/.exec(engines.vscode)[0];
  const parts = (v) => /^(\d+)\.(\d+)(?:\.(\d+))?(?:-|$)/.exec(v)?.slice(1).map((n) => Number(n ?? 0));
  const asked = parts(version);
  const least = parts(oldest);
  const differs = asked?.findIndex((n, i) => n !== least[i]) ?? -1;
  if (differs < 0 || asked[differs] > least[differs]) return null;
  return `E2E_VSCODE_VERSION=${version} is older than ${oldest}, the oldest VS Code the extension supports. The e2e tests do not run on it: it was never checked that such a version keeps out of your own ~/.copilot.`;
}

/** Downloads VS Code into the shared cache once (stable, or E2E_VSCODE_VERSION) and returns its executable. */
export async function vscodeExecutable() {
  const refusal = versionRefusal(process.env.E2E_VSCODE_VERSION || 'stable');
  if (refusal) throw new Error(refusal);
  const { downloadAndUnzipVSCode } = await import('@vscode/test-electron');
  const cachePath = cacheDir();
  return withCacheLock(cachePath, () => downloadAndUnzipVSCode({ cachePath, version: process.env.E2E_VSCODE_VERSION || 'stable' }));
}

/**
 * Starts the isolated VS Code on the sandbox's work folder and waits for the workbench. `args` adds command-line
 * switches; the screenshot script (docs/dev/screenshots.md) passes `--force-device-scale-factor`, the scenarios none.
 * A start that fails closes the window it opened (readyPage); Playwright ends one it could not connect to itself.
 */
export async function launch(s, { args = [] } = {}) {
  const { _electron } = await import('playwright-core');
  const exe = await vscodeExecutable();
  const app = await _electron.launch({
    executablePath: exe,
    args: [
      ...args,
      s.work,
      `--extensionDevelopmentPath=${ROOT}`,
      `--extensionDevelopmentPath=${CLAUDE_CODE_STUB}`,
      `--user-data-dir=${s.userData}`,
      `--extensions-dir=${s.extensions}`,
      '--new-window',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-workspace-trust',
      '--disable-telemetry',
      '--disable-updates',
      '--no-cached-data',
    ],
    env: vscodeEnv(s),
    timeout: 90_000,
  });
  return { app, page: await readyPage(app, s) };
}

/**
 * The first window of `app`, once its workbench is drawn and its extension host has started. When either does not come,
 * nobody else has the handle, so `app` is closed before the error goes on: the window stayed open otherwise (SA-799).
 */
export async function readyPage(app, s, { hostReady = waitForExtensionHost, closeIn } = {}) {
  let page;
  try {
    page = await app.firstWindow();
    await page.waitForSelector('.monaco-workbench', { timeout: 90_000 });
    await hostReady(s);
    return page;
  } catch (err) {
    // VS Code logs the mutex wait to main.log only, not to its stdout or stderr.
    const why = page ? null : updateMutexError(mainLogs(s.userData));
    await closeApp(app, closeIn);
    throw why ? new Error(why) : err;
  }
}

/** Closes a VS Code this run started, by force (killApp) when it has not closed in `ms`. */
export async function closeApp(app, ms = 20_000) {
  let timer;
  const closed = app.close().then(() => true, () => false);
  const done = await Promise.race([closed, new Promise((r) => (timer = setTimeout(() => r(false), ms)))]);
  clearTimeout(timer);
  if (!done) killApp(app);
}

/**
 * Ends a VS Code that did not close when asked, as one whose page is stuck in a loop does not. On Windows the process
 * Playwright started is not VS Code's own, and killing it alone left VS Code running, its stuck page using a whole core
 * and its sandbox held open, so the processes under it go too.
 */
export function killApp(app) {
  const proc = app.process();
  // One that has ended is left alone: Windows may have given its number to another program since.
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform !== 'win32') return void proc.kill('SIGKILL');
  try {
    execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 20_000 });
  } catch {
    // Some of them ended meanwhile, or it took too long: what is left is ended as before.
    proc.kill();
  }
}

/**
 * The installed VS Code's jump list: the file's name is a hash of the taskbar id `Microsoft.VisualStudioCode`, which the
 * downloaded copy has too.
 */
const JUMP_LIST = ['Microsoft', 'Windows', 'Recent', 'CustomDestinations', '1ced32d74a95c7bc.customDestinations-ms'];
const LINK_HANDLER = 'HKCU\\Software\\Classes\\vscode\\shell\\open\\command';

/**
 * The downloaded copies (`vscode-win32-x64-archive-1.151.1`) that `bytes` names a Code.exe of, sorted: the folder names
 * directly under `cache`. A jump list holds its paths both as UTF-16, at odd and even offsets, and in the system's
 * 8-bit text, some with `%USERPROFILE%` for the home folder.
 */
export function testCopiesNamed(bytes, cache = cacheDir(), home = os.homedir()) {
  const buf = Buffer.from(bytes);
  const text = [buf.toString('latin1'), buf.toString('utf16le'), buf.subarray(1).toString('utf16le')].join('\n').toLowerCase();
  const roots = [cache.toLowerCase()];
  if (roots[0].startsWith(home.toLowerCase() + '\\')) roots.push('%userprofile%' + roots[0].slice(home.length));
  const found = new Set();
  for (const root of roots) {
    for (let at = text.indexOf(root + '\\'); at >= 0; at = text.indexOf(root + '\\', at + 1)) {
      const m = /^([^\\/:*?"<>|\0\r\n]+)\\(?:[^:*?"<>|\0\r\n]*\\)?code\.exe/.exec(text.slice(at + root.length + 1, at + root.length + 600));
      if (m) found.add(m[1]);
    }
  }
  return [...found].sort();
}

/** What on this machine starts a downloaded copy of VS Code: `{ jumpList, linkHandler }`, each as testCopiesNamed gives it. Only read. */
export function launchersNow() {
  let list = '';
  let handler = '';
  try {
    list = readFileSync(path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), ...JUMP_LIST));
  } catch {
    // No list: VS Code was never on this taskbar.
  }
  try {
    handler = execFileSync('reg', ['query', LINK_HANDLER, '/ve'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    // No handler.
  }
  return { jumpList: testCopiesNamed(list), linkHandler: testCopiesNamed(handler) };
}

const LAUNCHERS = { jumpList: "the taskbar's VS Code list", linkHandler: 'the vscode: link handler' };
const PUT_BACK = 'Restarting the installed VS Code (from the Start menu) puts both back. See docs/dev/e2e.md, under "Is this window the test copy?".';

/**
 * Compares launchersNow() from before and after a run. `error` when one names a downloaded copy it did not name before;
 * `note` when one still names a copy from an earlier run, which this run neither caused nor repairs. Any other change is
 * the installed VS Code's own and does not count.
 */
export function compareLaunchers(before, after) {
  const say = (which) => which.map(([k, names]) => `${LAUNCHERS[k]} (${names.join(', ')})`).join(' and ');
  const added = [];
  const kept = [];
  for (const k of Object.keys(LAUNCHERS)) {
    const fresh = after[k].filter((n) => !before[k].includes(n));
    if (fresh.length) added.push([k, fresh]);
    else if (after[k].length) kept.push([k, after[k]]);
  }
  return {
    error: added.length
      ? `during this run ${say(added)} came to start the downloaded VS Code, on the real profile. An e2e run going on at the same time from a checkout without SA-574's fix does this too. ${PUT_BACK}`
      : undefined,
    note: kept.length ? `${say(kept)} already started the downloaded VS Code before this run, on the real profile. ${PUT_BACK}` : undefined,
  };
}

/** The shape of every session id the scenarios write down (sessionIdFor and their own). */
const TEST_SESSION = /^e2e[0-9a-f]{5}-[0-9a-f]{4}-4000-8000-[0-9a-f]{12}$/i;
/** Any session's id. `session-state` has other names in it, as `.session-operation-locks`, in the sandbox and out of it. */
const SESSION = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The user's own Copilot folders: the one in the home folder, and any this process's environment names. */
function realCopilotDirs() {
  const { COPILOT_HOME, XDG_STATE_HOME } = process.env;
  const dirs = [path.join(os.homedir(), '.copilot'), COPILOT_HOME, XDG_STATE_HOME && path.join(XDG_STATE_HOME, '.copilot')];
  return [...new Set(dirs.filter(Boolean).map((d) => path.resolve(d)))];
}

/** The names in a folder, or none when there is no such folder. */
function namesIn(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The session ids Copilot folders name: `{ folders, cached }`, those with a folder in `session-state` and those in
 * VS Code's `vscode.session.metadata.cache.json`. Only read.
 */
export function copilotSessionsNow(dirs = realCopilotDirs()) {
  const folders = [];
  const cached = [];
  for (const dir of dirs) {
    folders.push(...namesIn(path.join(dir, 'session-state')));
    try {
      cached.push(...Object.keys(JSON.parse(readFileSync(path.join(dir, 'vscode.session.metadata.cache.json'), 'utf8'))));
    } catch {
      // No such file, or the installed VS Code is writing it.
    }
  }
  return { folders, cached };
}

/**
 * Compares copilotSessionsNow() from before and after a run. `error` when a test session was added to the user's own
 * Copilot folder, `note` when one was there before. A test session has an id shaped like the scenarios' or is one of
 * `own`, the ids in the sandbox (a chat started in a run has a random one). Any other is the user's own, who may be
 * using Copilot meanwhile. An id only the cache gained does not count when its folder was there before: the installed
 * VS Code lists what it finds.
 */
export function compareCopilotSessions(before, after, own = []) {
  const known = new Set([...before.folders, ...before.cached]);
  const isTest = (id) => TEST_SESSION.test(id) || (SESSION.test(id) && own.includes(id));
  const added = [...new Set([...after.folders, ...after.cached])].filter((id) => isTest(id) && !known.has(id)).sort();
  const kept = [...known].filter(isTest);
  const some = (ids) => `${ids.length} test session${ids.length === 1 ? '' : 's'} (${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ', ...' : ''})`;
  return {
    error: added.length
      ? `during this run ${some(added)} came into your own Copilot folder, ~/.copilot. An e2e run going on at the same time from a checkout without SA-726's fix does this too. Nothing was removed. See docs/dev/e2e.md, under "What keeps it isolated".`
      : undefined,
    note: kept.length ? `${some(kept)} from an earlier run were already in your own Copilot folder, ~/.copilot; this check cannot see the same ones written again.` : undefined,
  };
}

/**
 * Call before VS Code starts; call the function it returns once VS Code has closed and before the sandbox is removed.
 * That gives `{ error, note }`: whether the run left anything that starts the downloaded VS Code on the user's real
 * profile (Windows only), whether VS Code kept its shared data in the sandbox, not in `~/.vscode-shared`, and whether
 * a test session came into the user's own Copilot folder (`copilotDirs`, for the tests).
 */
export function realProfileCheck(s, copilotDirs = realCopilotDirs()) {
  const windows = process.platform === 'win32';
  const before = windows ? launchersNow() : undefined;
  const sessionsBefore = copilotSessionsNow(copilotDirs);
  return () => {
    const launchers = windows ? compareLaunchers(before, launchersNow()) : {};
    const own = [s.copilot, s.xdgState && path.join(s.xdgState, '.copilot')].filter(Boolean).flatMap((d) => namesIn(path.join(d, 'session-state')));
    const copilot = compareCopilotSessions(sessionsBefore, copilotSessionsNow(copilotDirs), own);
    const shared = existsSync(path.join(s.dir, 'shared-data'))
      ? undefined
      : 'VS Code kept no shared-data folder in the sandbox, so it was not in portable mode and wrote to ~/.vscode-shared';
    const all = (...texts) => texts.filter(Boolean).join('; ') || undefined;
    return { error: all(shared, launchers.error, copilot.error), note: all(launchers.note, copilot.note) };
  };
}

/** The text of every main.log under a user-data folder, or '' (VS Code writes one per start, in logs/<time>/). */
function mainLogs(userData) {
  const logs = path.join(userData, 'logs');
  let text = '';
  try {
    for (const dir of readdirSync(logs)) {
      try {
        text += readFileSync(path.join(logs, dir, 'main.log'), 'utf8');
      } catch {}
    }
  } catch {}
  return text;
}

/**
 * The error to give when VS Code would not open a window because another VS Code's update holds the `vscode-updating`
 * mutex, or null when `text` (its main.log) does not say so. On Windows, an update the installed VS Code
 * has downloaded runs its setup in the background, which holds that mutex until every window of the installed VS Code
 * is closed and the update is applied. VS Code 1.123 to 1.130 check it in a zip build as well, wait 30 s and quit, so a
 * run pinned to one of them (E2E_VSCODE_VERSION) fails on `firstWindow` with a bare timeout. From 1.131 a zip build
 * skips the check. See docs/dev/e2e.md, under E2E_VSCODE_VERSION.
 */
export function updateMutexError(text) {
  if (!/vscode-updating|is currently being updated/i.test(text)) return null;
  const version = process.env.E2E_VSCODE_VERSION || 'stable';
  return (
    `VS Code ${version} would not start: the installed VS Code is applying an update and holds the "vscode-updating" ` +
    'mutex, and this version refuses to open while it is held. Let the installed VS Code finish its update (restart ' +
    'it, or close all its windows and wait for it to come back), then rerun. See docs/dev/e2e.md, under E2E_VSCODE_VERSION.'
  );
}

/** How long a run waits for the extension host to start before its first scenario (see waitForExtensionHost). */
const EXTENSION_HOST_TIMEOUT_MS = 120_000;
/** A start slower than this gets a `note:` line, so a run beside another one shows where its time went. */
const EXTENSION_HOST_NOTE_MS = 10_000;

/**
 * Waits until the extension host has started and run its startup extensions: the Claude Code stub activates on
 * `onStartupFinished` and writes a `settings` line first thing. The workbench is drawn well before that, and SessionsAI
 * activates only when its view opens, so without this the first scenario's own waits (20 s for a sidebar card) also
 * covered the extension host's start. Two VS Codes starting at once (two e2e runs, from two worktrees) can push that
 * start past 10 s, when VS Code shows "Extension host did not start in 10 seconds", and the first scenario then failed
 * on the sidebar's loading skeleton while every later one passed (SA-400). This wait has a limit of its own, and its
 * error names the slow start rather than a missing card.
 */
async function waitForExtensionHost(s) {
  const started = Date.now();
  await waitFor(
    'the extension host to start (the Claude Code stub\'s first "settings" line); VS Code may be starting slowly beside another e2e run or a busy machine',
    () => events(s).some((e) => e.event === 'settings'),
    EXTENSION_HOST_TIMEOUT_MS,
    250,
  );
  const took = Date.now() - started;
  if (took > EXTENSION_HOST_NOTE_MS) console.log(`     note: the extension host took ${(took / 1000).toFixed(1)}s to start`);
}

/**
 * Puts the workbench back to one empty, unlocked editor group before a scenario: closes whatever picker or menu is open,
 * then every editor and editor group, unlocks the group that is left and closes the panel (see RESET_COMMAND). Resume,
 * Continue and Send open their terminal beside the active editor, so each adds a group; left open over a full run they
 * squeeze the side bar to its narrowest, where a card's hover buttons no longer fit and clicking one fails. A transcript closed here with a
 * chat still replying lets the reply finish, as closing its tab does.
 */
export async function resetWorkbench(page) {
  await page.keyboard.press('Escape').catch(() => undefined);
  await unscrollWebviews(page);
  const editors = page.locator('.part.editor .tabs-container .tab');
  const groups = page.locator('.part.editor .editor-group-container');
  const locked = page.locator('.part.editor .editor-group-container.locked');
  const panel = page.locator('.part.panel');
  const reset = async () => (await editors.count()) === 0 && (await groups.count()) <= 1 && (await locked.count()) === 0 && !(await panel.isVisible());
  if (await reset()) return;
  const closed = async () => {
    // An editor with unsaved text (an untitled file a scenario opened, or a proposed edit's side it typed into) asks
    // whether to save it before it closes, and the dialog holds the close until it is answered. Nothing a scenario leaves
    // open is meant to be kept.
    const dontSave = page.locator('.monaco-dialog-box .monaco-button', { hasText: /^Don.t Save$/ });
    if (await dontSave.count()) await dontSave.first().click();
    return reset();
  };
  // Take the keyboard out of any webview first. Pressed in a transcript, the key's keydown closes the tab and its
  // webview goes with it before the keyups: the window was then left with focus nowhere, and a scenario once hung
  // here until its time ran out. Blurring the webview's iframe puts focus on the workbench, which stays.
  await page.evaluate(() => {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  });
  await page.keyboard.press(RESET_PRESS);
  try {
    await waitFor('every editor, editor group and the panel to close and the group left to be unlocked', closed, 4_000);
    return afterReset(page);
  } catch {}
  // The key did not reach the workbench. Seen after a markdown preview was the last editor opened: the keyboard stayed
  // in a webview frame and every later scenario's reset timed out the same way (SA-183). Put focus on an editor tab,
  // which is the workbench's own page and opens nothing, and press again.
  await page.evaluate(() => {
    document.activeElement?.blur?.();
    document.querySelector('.part.editor .tabs-container .tab')?.focus();
  });
  await page.keyboard.press(RESET_PRESS);
  await waitFor('every editor, editor group and the panel to close and the group left to be unlocked', closed, 6_000).catch(async (err) => {
    throw new Error(`${err.message}; the workbench: ${JSON.stringify(await workbenchState(page))}`);
  });
  return afterReset(page);
}

/**
 * What the workbench shows, for an error message: whether the window has focus and what has it, the editor tabs, how
 * many editor groups there are and how many of them are locked, and any dialog's text.
 */
async function workbenchState(page) {
  return page
    .evaluate(() => ({
      hasFocus: document.hasFocus(),
      active: document.activeElement ? `${document.activeElement.tagName}.${String(document.activeElement.className).slice(0, 80)}` : null,
      tabs: [...document.querySelectorAll('.part.editor .tabs-container .tab')].map((t) => (t.textContent || '').trim()),
      groups: document.querySelectorAll('.part.editor .editor-group-container').length,
      lockedGroups: document.querySelectorAll('.part.editor .editor-group-container.locked').length,
      panel: !!document.querySelector('.part.panel')?.getClientRects().length,
      dialog: (document.querySelector('.monaco-dialog-box')?.textContent || '').trim() || null,
    }))
    .catch(() => ({}));
}

/** The end of resetWorkbench, once every editor is closed. */
async function afterReset(page) {
  // Closing a terminal can still leave the window with focus nowhere; a click on the empty editor area gives it back.
  if (!(await page.evaluate(() => document.hasFocus()))) await page.locator('.part.editor').click();
}

/**
 * Scrolls the workbench's box around each webview back to the top, and returns how many were scrolled.
 *
 * VS Code draws a webview as an iframe in a `.webview-overlay-content` box laid over its view. The iframe is inline, so
 * the box can scroll by a few pixels (4 in the sidebar), and a `scrollIntoView` in the webview, which scrolls every
 * scrollable ancestor up through the frames, scrolls it. The iframe then sits a few pixels above where VS Code put it,
 * and from then on a click into that webview now and then reaches the workbench's iframe element instead of the page in
 * it: the click is lost, and so is a right-click that should open the sidebar's menu (SA-64). `resume`'s card buttons
 * did it (they centred the card with scrollIntoView), and so did the sidebar's arrow keys and the transcript's find (F3)
 * until they scrolled only their own scrollers (SA-69). Run before each scenario, so one scenario's scroll cannot break the
 * next one's clicks.
 */
export async function unscrollWebviews(page) {
  return page
    .evaluate(() => {
      let n = 0;
      for (const box of document.querySelectorAll('.webview-overlay-content')) {
        if (box.scrollTop || box.scrollLeft) {
          box.scrollTop = 0;
          box.scrollLeft = 0;
          n++;
        }
      }
      return n;
    })
    .catch(() => 0);
}

/**
 * The workbench's boxes around webviews (see `unscrollWebviews`) that are scrolled, as `{ top, left }` each; empty when
 * every one sits at 0. A scenario that scrolls inside a webview checks this is empty afterwards: the pages scroll only
 * their own scrollers (SA-69), never the box.
 */
export async function scrolledWebviews(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.webview-overlay-content')].filter((b) => b.scrollTop || b.scrollLeft).map((b) => ({ top: b.scrollTop, left: b.scrollLeft })),
  );
}

// ---------- what a failure looked like ----------

/**
 * `work()`'s result, or an error with `late: true` that says `what` took over `ms`. The work itself is not stopped: a
 * page that never answers leaves its promise pending for good, and this only stops waiting for it. The runner gives up
 * the window such an error came from, so what goes on in it cannot reach the next scenario (SA-555).
 */
export function within(ms, what, work) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(Object.assign(new Error(`${what} took over ${ms / 1000}s`), { late: true })), ms)));
  return Promise.race([Promise.resolve().then(work), late]).finally(() => clearTimeout(timer));
}

/**
 * `value` with `<sandbox>` for the sandbox folder `dir` in every string in it, for a report people paste elsewhere: the
 * folder is under the user's home, so its path holds their name. Found with either slash, single or doubled (JSON), in
 * any case, in a file: URI, from `~`, and as the name Claude Code gives the folder's project (`projectDirName`). A path
 * cut short is not found, so cut a text after this, not before.
 */
export function hideSandbox(value, dir, home = os.homedir()) {
  if (!dir) return value;
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const joined = (p) => p.split(/[\\/]/).map((part) => `(?:${literal(part)}|${literal(encodeURIComponent(part))})`).join('(?:[\\\\/]+|%5C|%2F)');
  const forms = [joined(dir), literal(projectDirName(dir))];
  if (dir.toLowerCase().startsWith(home.toLowerCase())) forms.push(joined(`~${dir.slice(home.length)}`));
  const found = new RegExp(forms.join('|'), 'gi');
  const hide = (v) => {
    if (typeof v === 'string') return v.replace(found, '<sandbox>');
    if (Array.isArray(v)) return v.map(hide);
    if (v && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, hide(x)]));
    return v;
  };
  return hide(value);
}

/** `work`'s result, or what went wrong with it: an error, or no answer in `ms`. Never throws. */
const settled = (work, ms = 5_000) => {
  let timer;
  const late = new Promise((r) => (timer = setTimeout(() => r(`no answer in ${ms} ms`), ms)));
  return Promise.race([Promise.resolve().then(work).catch((err) => `unknown: ${err.message}`), late]).finally(() => clearTimeout(timer));
};

/**
 * Keeps every notification VS Code shows from here on, for `whatShows`: a toast hides itself after 10 to 15 s, so one
 * that says why an edit was refused is gone by the time a 15 s wait for that edit runs out. Safe to call again.
 */
export async function recordToasts(page) {
  await page
    .evaluate(() => {
      if (window.__e2eToasts) return;
      window.__e2eToasts = [];
      let shown = [];
      setInterval(() => {
        const now = [...document.querySelectorAll('.notifications-toasts .notification-list-item-message')].map((t) => (t.textContent || '').trim()).filter(Boolean);
        for (const text of now) if (!shown.includes(text)) window.__e2eToasts.push({ t: Date.now(), text });
        shown = now;
      }, 250);
    })
    .catch(() => undefined);
}

/** The notifications shown since `since` (a `Date.now()`), as `{ t, text }`, those already hidden too (see `recordToasts`). */
export const toastsSince = (ctx, since) => ctx.page.evaluate((from) => (window.__e2eToasts ?? []).filter((x) => x.t >= from), since);

/**
 * What the window shows, for a failure's report. `picker` is the open quick pick or input box: its title, what is
 * typed in it, its message and its first rows; null when none is open. `toasts` are the notifications since `since`,
 * with `at` in ms after it, those already hidden too (see `recordToasts`). `windowFocused` is the OS focus (see
 * `focusState`), `active` the workbench's element with the keyboard, and `keyboardIn` the webview documents that have
 * it, outermost first: the last one's `active` is where a key goes, unless it is an IFRAME, when no page has it. The
 * sandbox's path is `<sandbox>` in all of it (see `hideSandbox`).
 */
export async function whatShows(ctx, since) {
  const [workbench, windowFocused, picker, toasts, frames] = await Promise.all([
    settled(() => workbenchState(ctx.page)),
    settled(() => windowHasFocus(ctx)),
    settled(() =>
      ctx.page.evaluate(() => {
        const box = document.querySelector('.quick-input-widget');
        if (!box || !box.getClientRects().length) return null;
        const text = (sel) => (box.querySelector(sel)?.textContent || '').trim();
        return {
          title: text('.quick-input-title'),
          typed: box.querySelector('.quick-input-box input')?.value ?? null,
          message: text('.quick-input-message'),
          rows: [...box.querySelectorAll('.quick-input-list .monaco-list-row')].slice(0, 12).map((r) => {
            const tick = r.querySelector('input[type="checkbox"], [role="checkbox"]');
            const ticked = tick && (tick.checked || tick.getAttribute('aria-checked') === 'true');
            return `${ticked ? '[x] ' : ''}${(r.querySelector('.label-name')?.textContent || '').trim()}${r.classList.contains('focused') ? ' (focused)' : ''}`;
          }),
        };
      }),
    ),
    settled(async () => (await toastsSince(ctx, since)).map((x) => ({ at: x.t - since, text: x.text }))),
    settled(() =>
      Promise.all(
        ctx.page.frames().slice(1).map((f) =>
          settled(
            () =>
              f.evaluate(() => {
                if (!document.hasFocus()) return null;
                const el = document.activeElement;
                const app = document.querySelector('#app[data-key]');
                return {
                  page: app ? app.dataset.key : document.querySelector('main[aria-label]')?.getAttribute('aria-label') || document.title,
                  active: el ? `${el.tagName}${el.id ? `#${el.id}` : ''}.${String(el.className).slice(0, 60)}` : null,
                };
              }),
            2_000,
          ),
        ),
      ),
    ),
  ]);
  // Under Playwright the workbench's own hasFocus stays true whatever has the OS focus, so it is left out.
  const { hasFocus, ...rest } = typeof workbench === 'object' ? workbench : { workbench };
  const shows = hideSandbox(
    { picker, toasts, windowFocused: windowFocused ?? 'unknown', ...rest, keyboardIn: Array.isArray(frames) ? frames.filter((f) => f && typeof f === 'object') : frames },
    ctx.s?.dir,
  );
  // Cut only now: a path cut short in the page would keep the user's name and not be recognised.
  if (Array.isArray(shows.toasts)) shows.toasts = shows.toasts.map((x) => ({ ...x, text: x.text.slice(0, 300) }));
  if (Array.isArray(shows.tabs)) shows.tabs = shows.tabs.map((t) => t.slice(0, 60));
  if (shows.dialog) shows.dialog = shows.dialog.slice(0, 160);
  return shows;
}

/**
 * Makes a scenario's `ctx.failed(err, more)`, which takes the screenshot `shot` and reads `whatShows` at the moment of a
 * failure. A helper whose `finally` changes what is on screen (`withSetting` clears the vault folder) calls it before
 * that; the runner calls it for a failure nobody reported. Only the first call counts, so a cleanup that fails too, or a
 * scenario still running after its time ran out, does not replace the first picture. `more` maps names to functions
 * whose results go in the report, such as the item's file. Resolves with `{ error, shows }`, the sandbox's path hidden
 * in both, and never throws.
 */
export function failureReporter(ctx, shot) {
  const since = Date.now();
  let first;
  const report = async (err, more) => {
    await settled(() => ctx.page.screenshot({ path: shot, timeout: 5_000 }), 6_000);
    const shows = await whatShows(ctx, since);
    for (const [name, read] of Object.entries(more)) shows[name] = await settled(read);
    return hideSandbox({ error: err.message, shows }, ctx.s?.dir);
  };
  return (err, more = {}) => (first ??= report(err, more));
}

// ---------- what scenarios use ----------

/** Polls `check` until it returns something truthy, or throws `what` after `timeout` ms. */
export async function waitFor(what, check, timeout = 15_000, every = 150) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const v = await check();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) {
      throw new Error(`Timed out after ${timeout} ms waiting for ${what}${last ? ` (last error: ${last.message})` : ''}`);
    }
    await sleep(every);
  }
}

/**
 * Waits until the webview page `frame()` returns has the keyboard (`document.hasFocus()`), as a new transcript tab's page
 * should once it has loaded. `since` is when the scenario opened the tab or clicked into the page.
 *
 * A webview's page has the keyboard only while VS Code's window is the one with the OS focus. Another window that takes
 * it (another e2e run's VS Code, started while this one runs, or any other program) leaves every page here with
 * `hasFocus()` false, however the extension focused the tab, and the wait used to time out (SA-274). So when the wait
 * runs out and the window has lost the OS focus, this takes it back and waits once more, with a `note:` line. That hides
 * no fault of the extension's: a window that gets the focus back gives the keyboard to whatever had it in the window, so
 * a tab the extension never focused still fails. On a timeout the error says why: see `focusState`.
 */
export async function waitForKeyboard(ctx, frame, what, since, timeout = 5_000) {
  const hasKeyboard = async () => (await frame()).evaluate(() => document.hasFocus());
  try {
    return await waitFor(what, hasKeyboard, timeout);
  } catch (err) {
    let last = err;
    if ((await windowHasFocus(ctx)) === false) {
      console.log(`     note: another window had the OS focus while waiting for ${what}; taking it back`);
      await focusWindow(ctx);
      try {
        return await waitFor(what, hasKeyboard, timeout);
      } catch (again) {
        last = again;
      }
    }
    throw new Error(`${last.message}; ${JSON.stringify(await focusState(ctx, since))}`);
  }
}

/** Whether the scenario's VS Code window has the OS focus, as Electron's main process sees it; undefined if it cannot say. */
async function windowHasFocus(ctx) {
  const win = await ctx.app.browserWindow(ctx.page).catch(() => undefined);
  return win?.evaluate((w) => w.isFocused()).catch(() => undefined);
}

/**
 * Gives the scenario's VS Code window the OS focus back. Windows lets a program that is not in front only flash its
 * taskbar button, so if `focus()` alone does not do it, the window is put on top for a moment first.
 */
async function focusWindow(ctx) {
  const win = await ctx.app.browserWindow(ctx.page).catch(() => undefined);
  if (!win) return;
  await win.evaluate((w) => w.focus()).catch(() => undefined);
  if (await waitFor('the window to take the focus', () => windowHasFocus(ctx), 1_000).catch(() => false)) return;
  await win
    .evaluate((w) => {
      w.setAlwaysOnTop(true);
      w.focus();
      w.setAlwaysOnTop(false);
    })
    .catch(() => undefined);
}

/**
 * Leaves the scenario's VS Code window for another and comes back, as alt-tab does (SA-416). A small window of the
 * scenario's own Electron takes the OS focus, then VS Code's window gets it back and the small window is closed. A real
 * OS Alt+Tab is not driven, since it would take over the desktop of whoever runs the tests.
 *
 * With `altHeld`, Alt goes down in whatever has the keyboard before the window is left and comes up only after the
 * return, as it does when the user holds Alt through the switch: that release is what VS Code's title bar took as a
 * lone Alt press and focused its menu. `frame` is the page that should lose and get back the window's focus, waited on
 * both ways; without it the steps are only paced. `whileAway` runs once the window is left and before it is focused
 * again, for input that reaches the page first, as a mouse press does when a click brings the window back.
 * `afterRelease` runs straight after Alt comes up (after the return, without `altHeld`), for what the user does at
 * once. Resolves once that is done and the workbench has had a moment to act on it.
 */
export async function leaveWindowAndReturn(ctx, { altHeld = false, frame, whileAway, afterRelease } = {}) {
  const pageFocused = async () => (await frame()).evaluate(() => document.hasFocus());
  if (altHeld) await ctx.page.keyboard.down('Alt');
  try {
    await ctx.app.evaluate(({ BrowserWindow }) => {
      const w = new BrowserWindow({ width: 240, height: 120, x: 40, y: 40, show: true, title: 'e2e away', webPreferences: { sandbox: true } });
      globalThis.__e2eAway = w;
      w.focus();
    });
    if (frame) await waitFor('the page to lose the window focus', async () => !(await pageFocused()), 5_000);
    else await new Promise((r) => setTimeout(r, 500));
    if (whileAway) await whileAway();
    await focusWindow(ctx);
    if (frame) await waitFor('the page to get the window focus back', pageFocused, 5_000);
    else await new Promise((r) => setTimeout(r, 500));
  } finally {
    await ctx.app
      .evaluate(() => {
        globalThis.__e2eAway?.destroy();
        globalThis.__e2eAway = undefined;
      })
      .catch(() => undefined);
    if (altHeld) await ctx.page.keyboard.up('Alt');
  }
  if (afterRelease) await afterRelease();
  await new Promise((r) => setTimeout(r, 300));
}

/** The element of the workbench (not of any webview) that has the keyboard, as `TAG.class`; `IFRAME.webview` when a webview does. */
export const workbenchActive = (ctx) =>
  ctx.page.evaluate(() => (document.activeElement ? `${document.activeElement.tagName}.${String(document.activeElement.className).slice(0, 80)}` : null));

/**
 * Why a page has or has not the keyboard, for an error message (SA-274). `windowFocused` is whether the scenario's VS
 * Code window has the OS focus now, as Electron's main process sees it. The workbench's own page cannot say: under
 * Playwright its `document.hasFocus()` stays true, and so does `vscode.window.state.focused`, while another window has
 * the focus. `focusOnLoad` is the extension's check when the tab's first page loaded (`focus-on-load` in
 * src/transcriptPanel.ts, ms after `since`): whether the tab was active, the window's focus as the extension saw it, how
 * often the keyboard went elsewhere since the tab opened, how long after it was set the page loaded, and whether it
 * focused the tab again. `active` is the element of the workbench that has the focus (`IFRAME.webview` when a webview
 * does).
 */
export async function focusState(ctx, since) {
  const load = events(ctx.s)
    .filter((e) => e.event === 'focus-on-load' && e.session === ctx.id && e.t >= since)
    .at(-1);
  const { t, i, event, session, ...focusOnLoad } = load ?? {};
  return {
    windowFocused: (await windowHasFocus(ctx)) ?? 'unknown',
    focusOnLoad: load ? { at: t - since, ...focusOnLoad } : 'not recorded',
    active: await ctx.page
      .evaluate(() => (document.activeElement ? `${document.activeElement.tagName}.${String(document.activeElement.className).slice(0, 60)}` : null))
      .catch((err) => err.message),
  };
}

/**
 * Makes the workbench's own focus on the next webview tab to open be lost, as it is when it lands before the tab's page
 * has loaded (SA-276). Call it just before the click that opens the tab. The next time the workbench's focus moves to a
 * webview other than the one that has it now (the sidebar, after a click in it), its page takes it straight back out,
 * once, so only the extension's own re-focus on `pageLoaded` can give the new tab the keyboard. Without this the
 * workbench's focus sometimes lands by itself, and a tab the extension never focused again passed.
 *
 * The page polls `document.activeElement` every few ms rather than listening for `focusin`: focus moving from one
 * webview's iframe to another's fires no focus event in the workbench's page. The workbench focuses the new iframe some
 * 600 ms before the page loads, so the poll is well in time. It gives up after 10 s. Returns a function that says when
 * (Date.now(), in ms) the focus was taken away, or null if no webview took it.
 */
export async function loseNextWebviewFocus(ctx) {
  await ctx.page.evaluate(() => {
    const had = document.activeElement;
    const state = { at: null };
    window.__loseNextWebviewFocus = state;
    const timer = setInterval(() => {
      const el = document.activeElement;
      if (!(el instanceof HTMLIFrameElement) || !el.classList.contains('webview') || el === had) return;
      clearInterval(timer);
      state.at = Date.now();
      el.blur();
    }, 1);
    setTimeout(() => clearInterval(timer), 10_000);
  });
  return () => ctx.page.evaluate(() => window.__loseNextWebviewFocus?.at ?? null);
}

/**
 * Holds back the `load` event of the next transcript page to open, as a slow stylesheet or a busy machine does, so a
 * scenario can act in the page before it (SA-473). Call it just before the click that opens the tab. VS Code shows a
 * page whose `load` has not come 200 ms after writing it, so its buttons can be clicked by then. Returns
 * `frame(selector)`, the page with `selector` once it is showing with its `load` still held; `release(frame)`, which
 * lets the `load` listeners run; and `stop()`, after which new pages load as usual. A page nobody released loads by
 * itself after 10 s.
 */
export async function holdNextPageLoad(ctx) {
  const script = await ctx.page.context().addInitScript(() => {
    // Only the page itself, which has a parent of its own origin. VS Code writes it into an empty document, which keeps
    // the window and what is set on it here.
    if (!window.frameElement || window.__releaseLoad) return;
    const add = window.addEventListener;
    const held = [];
    window.addEventListener = function (type, listener, options) {
      if (type === 'load') held.push(listener);
      else add.call(this, type, listener, options);
    };
    window.__releaseLoad = () => {
      delete window.__releaseLoad;
      window.addEventListener = add;
      const run = (e) => held.forEach((l) => l.call(window, e));
      if (document.readyState === 'complete') run(new Event('load'));
      else add.call(window, 'load', run, { once: true });
    };
    setTimeout(() => window.__releaseLoad?.(), 10_000);
  });
  return {
    frame: (selector) =>
      waitFor('the new page to show before its load', async () => {
        for (const f of ctx.page.frames()) {
          const shown = await f
            .evaluate((sel) => !!window.__releaseLoad && !!document.querySelector(sel) && window.frameElement?.style.visibility === 'visible', selector)
            .catch(() => false);
          if (shown) return f;
        }
        return undefined;
      }, 10_000, 20),
    release: (frame) => frame.evaluate(() => window.__releaseLoad()),
    stop: () => script.dispose(),
  };
}

/**
 * The webview frame whose document has `selector`. VS Code puts each webview in two nested iframes; Playwright lists
 * every frame, so this finds the inner one by what is in it rather than by VS Code's own markup.
 */
export function frameWith(page, selector, what = selector, timeout = 20_000) {
  return waitFor(`a webview with ${what}`, async () => {
    for (const f of page.frames()) {
      if (f.isDetached()) continue;
      if (await f.$(selector).catch(() => null)) return f;
    }
    return undefined;
  }, timeout, 250);
}

/**
 * The extension's own diagnostic lines (docs/dev/e2e.md): what it checked, not anything it started. A scenario that
 * asserts nothing ran for a session leaves these out. `chat-spawned` and the rest of the process's lines are not here.
 */
const EXTENSION_TRACE = new Set(['focus-on-load', 'chat-send', 'chat-send-closed', 'may-start-chat', 'chat-send-done']);
export const isExtensionTrace = (e) => EXTENSION_TRACE.has(e.event);

/**
 * What the stand-in (and the terminal stub) recorded about one session, or every session, oldest first. `i` is the
 * event's position in the file, which orders events from different processes.
 */
export function events(s, sessionId) {
  const text = existsSync(s.events) ? readFileSync(s.events, 'utf8') : '';
  const all = text
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return { ...JSON.parse(l), i };
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
  return sessionId ? all.filter((e) => e.session === sessionId || (e.event === 'terminal-resume' && String(e.args).includes(sessionId))) : all;
}

/** Waits for the stand-in to record `name` for the session (matching `match` when given); returns the event. */
export function waitEvent(s, sessionId, name, match = () => true, timeout = 20_000) {
  return waitFor(`the stand-in to record "${name}" for ${sessionId}`, () => events(s, sessionId).find((e) => e.event === name && match(e)), timeout);
}

/** The session's log file: a Claude Code session's, or with `source` 'copilot-cli' a Copilot CLI session's. */
export function logPath(s, sessionId, source = 'claude') {
  return source === 'copilot-cli'
    ? path.join(s.copilot, 'session-state', sessionId, 'events.jsonl')
    : path.join(s.claudeConfig, 'projects', projectDirName(s.work), `${sessionId}.jsonl`);
}

/** The session's log text. */
export function logText(s, sessionId, source = 'claude') {
  return readFileSync(logPath(s, sessionId, source), 'utf8');
}

/** Removes the sandbox; Windows may hold a file a moment after VS Code exits, so it retries. */
export async function removeSandbox(s) {
  for (let i = 0; i < 10; i++) {
    try {
      rmSync(s.dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(500);
    }
  }
}

export function resetOut() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
}

// ---------- steps scenarios share, whatever the area ----------

/** Shows the SessionsAI sidebar and returns its webview frame once the session's card is in it. */
export async function sidebar(ctx) {
  const { page, id } = ctx;
  const selector = `.card[data-id$=":${id}"]`;
  const visible = async () => {
    for (const f of page.frames()) {
      if (!f.isDetached() && (await f.$(selector).catch(() => null))) return f;
    }
    return undefined;
  };
  const frame = await visible();
  if (frame) return frame;
  // Clicking the activity bar icon of a view that is already showing hides it, so only click when it is not.
  const item = page.locator('.activitybar .action-item', { has: page.locator('[aria-label^="SessionsAI"]') }).first();
  if (!/\bchecked\b/.test((await item.getAttribute('class')) ?? '')) {
    await item.click();
  }
  return frameWith(page, selector, `the sidebar card of ${ctx.title}`);
}

/**
 * Scrolls the sidebar's list so the card `selector` sits in the middle of it, before a click on the card. Centred,
 * because a card scrolled to the very top of a long list sits under the sticky group header. Only the list scrolls:
 * left to Playwright, a click on a card out of view scrolls every ancestor up through the frames, the workbench's box
 * around the webview with them (by 0.67 px in a multi-area run), and a click into a scrolled box can be lost (see
 * unscrollWebviews, SA-64, SA-70).
 *
 * The lookup and the scroll are one `evaluate`, not a `$eval`: Playwright's `$eval` finds the element in one round trip
 * and runs the function on it in a second, and every state message re-renders the list (`$list.innerHTML = html`). A
 * re-render in between hands the function a detached card, whose `closest('.list')` is null (SA-108). If the card is
 * not in the list, this waits for it, and says what it found when it gives up.
 */
export async function centreCard(side, selector, timeout = 5_000) {
  let found;
  try {
    await waitFor(`the card ${selector} in the sidebar's list`, async () => {
      found = await side.evaluate((sel) => {
        const list = document.querySelector('#list.list');
        const el = list?.querySelector(sel);
        if (el) {
          const [r, l] = [el.getBoundingClientRect(), list.getBoundingClientRect()];
          list.scrollTop += r.top - l.top - (l.height - r.height) / 2;
          return 'ok';
        }
        const all = document.querySelectorAll(sel).length;
        const cards = list ? list.querySelectorAll('.card:not(.skeleton)').length : 0;
        const skeletons = list ? list.querySelectorAll('.card.skeleton').length : 0;
        const empty = list?.querySelector('.empty h3')?.textContent;
        return list
          ? `no match in #list (${all} anywhere in the page); the list has ${cards} cards, ${skeletons} skeletons${empty ? `, empty state "${empty}"` : ''}`
          : `no #list.list in the frame (${all} matches anywhere in the page)`;
      }, selector);
      return found === 'ok';
    }, timeout, 100);
  } catch (err) {
    err.message += found ? `; last look: ${found}` : '';
    throw err;
  }
}

/**
 * Clicks one of a sidebar card's quick-action buttons (`data-action`), which show only while the card is hovered: centres
 * the card, hovers it, and clicks the button, with Playwright's own scrolling off for both (`scroll: 'none'`).
 *
 * The buttons fade and slide in over 0.12 s when the card is hovered, so a click straight after the hover finds the
 * button "not stable". Playwright retries that, and each retry first scrolls the button into view with a forced
 * `scrollIntoView`, block 'end', then 'center', then 'start', round and round. That moves the list out from under the
 * mouse, so the card is no longer hovered and its own head "intercepts pointer events", and at 'start' the card sits
 * under the sticky group header, which intercepts instead. Logging in a multi-area run showed the list jumping
 * 500 -> 183 -> 488 -> 797 -> 795 -> 182 -> 488 px during one click; usually a 'center' lands, but in SA-106 none did
 * for 25 s. With the card centred, nothing needs scrolling, so the retries wait out the fade in place.
 */
export async function clickCardAction(side, card, action, timeout = 3_000) {
  await centreCard(side, card);
  await side.hover(card, { timeout, scroll: 'none' });
  await side.click(`${card} [data-action="${action}"]`, { timeout, scroll: 'none' });
}

/**
 * Starts recording, in the sidebar's page, what happens to a click on the card `selector`: `down`, `up` and `click`
 * for the mouse events (`:card` on that card, `:gone` on a copy of it no longer in the page, `:other` elsewhere), and
 * `render` each time the whole list is drawn again. `clickTrail` reads it back. The listeners go in once per page; each
 * call starts a new trail.
 */
async function watchCardClick(side, selector) {
  await side.evaluate((sel) => {
    window.__e2eClick = { sel, trail: [] };
    if (window.__e2eClickWatch) return;
    window.__e2eClickWatch = true;
    const note = (what) => window.__e2eClick.trail.push(what);
    for (const [type, name] of [['mousedown', 'down'], ['mouseup', 'up'], ['click', 'click']]) {
      document.addEventListener(
        type,
        (e) => {
          const card = e.target.closest?.(window.__e2eClick.sel);
          note(`${name}:${!card ? 'other' : card.isConnected ? 'card' : 'gone'}`);
        },
        true,
      );
    }
    const list = document.querySelector('#list.list');
    if (list) new MutationObserver(() => note('render')).observe(list, { childList: true });
  }, selector);
}

/** What `watchCardClick` recorded since it was last called, or `['page reloaded']` if the sidebar's page was replaced. */
const clickTrail = (side) => side.evaluate(() => window.__e2eClick?.trail ?? ['page reloaded']).catch((err) => [`unreadable: ${err.message.slice(0, 80)}`]);

/**
 * Opens the session's transcript from its sidebar card and returns the transcript's webview frame.
 *
 * The click is checked rather than trusted. The sidebar draws its whole list again (`$list.innerHTML = html`) on every
 * state message the extension posts: each reload of the session logs (1.5 s after any log is written), a change in
 * which sessions are live or kept warm, the view being shown again. When one lands between the click's mousedown and
 * its mouseup, the card under the pointer is a new element by the mouseup, the two have no element in common, and the
 * browser fires no `click`. Playwright's click still resolves, and nothing opens (SA-262; replacing the card during a
 * Playwright click does exactly this). So the sidebar's page records the click's events (`watchCardClick`), and a click
 * that never reached the card is made again, up to twice, with a note in the run's output. One that did reach it is
 * never repeated, since the extension has the request: if no transcript opens after that, the error says what the
 * workbench showed.
 */
export async function openTranscript(ctx) {
  const side = await sidebar(ctx);
  const card = `.card[data-id$=":${ctx.id}"]`;
  const trails = [];
  for (let attempt = 1; ; attempt++) {
    await centreCard(side, card);
    await watchCardClick(side, card);
    await side.click(card);
    let trail = [];
    const landed = await waitFor('the click to reach the card', async () => (trail = await clickTrail(side)).includes('click:card'), 1_000, 50).catch(() => false);
    trails.push(trail);
    if (landed || attempt === 3) break;
    console.log(`     note: the click on the card of ${ctx.title} did not reach it (${trail.join(' ')}); clicking again`);
  }
  try {
    return await transcript(ctx);
  } catch (err) {
    // A scrolled box around a webview is the other known way to lose a click (SA-64, SA-70).
    const boxes = await scrolledWebviews(ctx.page).catch(() => 'unknown');
    err.message += `; the clicks on the card: ${trails.map((t) => `[${t.join(' ')}]`).join(', ')}; boxes around webviews scrolled: ${JSON.stringify(boxes)}; the workbench: ${JSON.stringify(await workbenchState(ctx.page))}`;
    throw err;
  }
}

/** The session's open transcript frame. */
export function transcript(ctx) {
  return frameWith(ctx.page, `body[data-session*="${ctx.id}"] #composer`, `the transcript of ${ctx.title}`);
}

/** Picks "Chat here" in the message box's ⌃ menu, unless it is the target already. */
export async function chatHere(frame) {
  if (await frame.$eval('#chat-bar', (el) => !el.hidden)) return;
  await frame.click('#composer-more');
  await frame.click('#composer-menu [data-target="here"]');
  await frame.click('#composer-more');
  await waitFor('the chat bar to show', () => frame.$eval('#chat-bar', (el) => !el.hidden));
}

// The Chat here pickers (SA-212) are chips that open a list in the chat bar's #chat-pick-menu. `which` is `mode`,
// `model` or `effort`, so the chip is #chat-<which>. Scenarios go through these rather than the page's markup.

/** What a Chat here picker shows: its value, the chip's short name, its tooltip and its accessible name. */
export const chatPicker = (frame, which) =>
  frame.$eval(`#chat-${which}`, (b) => ({
    value: b.dataset.value ?? '',
    label: b.querySelector('.chat-pick-label')?.textContent || '',
    title: b.dataset.tip || '',
    name: b.getAttribute('aria-label') || '',
  }));

/** The first line of a picker's tooltip, after its name: what it shows with its notes ("Auto (Claude Code default)"). */
export const chatPickerText = async (frame, which) => (await chatPicker(frame, which)).title.split('\n')[0].replace(/^[^:]*: /, '');

/** Opens a picker's list with a click, unless it is open already, and returns once it shows. */
export async function openChatPicker(frame, which) {
  if (await frame.$eval(`#chat-${which}`, (b) => b.getAttribute('aria-expanded') !== 'true')) await frame.click(`#chat-${which}`);
  await frame.waitForSelector('#chat-pick-menu:not([hidden])', { timeout: 5_000 });
}

/**
 * A picker's entries as its list shows them: each one's value, its text with its note ("low (last used)"), the full
 * model name beside it, whether it can be picked, and whether it is the one shown. Escape closes the list again.
 */
export async function chatPickerEntries(frame, which) {
  await openChatPicker(frame, which);
  const entries = await frame.$$eval('#chat-pick-menu button[data-pick]', (bs) =>
    bs.map((b) => ({
      value: b.dataset.value ?? '',
      text: b.querySelector('.pick-text')?.textContent || '',
      detail: b.querySelector('.pick-detail')?.textContent || '',
      disabled: b.disabled,
      selected: b.getAttribute('aria-selected') === 'true',
    })),
  );
  await frame.page().keyboard.press('Escape');
  await waitFor(`the ${which} picker's list to close`, () => frame.$eval('#chat-pick-menu', (m) => m.hidden), 5_000);
  return entries;
}

/**
 * Picks `value` in a Chat here picker with the mouse, as a person would: the chip, then the entry. A permission mode
 * is then checked on the chip, since the next Send carries the mode the chip shows (SA-257). The model and effort chips
 * are not: they can go on to show what the chat reports (a model's full name), and a Send does not carry them.
 */
export async function pickChatOption(frame, which, value) {
  await openChatPicker(frame, which);
  await frame.click(`#chat-pick-menu button[data-value="${value}"]`, { timeout: 5_000 });
  await waitFor(`the ${which} picker's list to close`, () => frame.$eval('#chat-pick-menu', (m) => m.hidden), 5_000);
  if (which === 'mode') await waitFor(`the mode chip to show ${value}`, async () => (await chatPicker(frame, 'mode')).value === value, 5_000);
}

/**
 * Picks permission mode `value` and sends `text` with Enter in one go, inside the page, before the extension can answer
 * the pick: what a quick person with the keyboard can do, and what a busy extension host makes of a scenario's pick and
 * send (SA-257). Returns the mode the chip showed right after the pick.
 */
export const pickModeAndSendAtOnce = (frame, value, text) =>
  frame.evaluate(
    ({ value, text }) => {
      document.getElementById('chat-mode').click();
      document.querySelector(`#chat-pick-menu button[data-value="${value}"]`).click();
      const shown = document.getElementById('chat-mode').dataset.value;
      const box = document.getElementById('composer-input');
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return shown;
    },
    { value, text },
  );

/** Types `text` in the message box and sends it with Enter. */
export async function send(frame, text) {
  await frame.fill('#composer-input', text);
  await frame.press('#composer-input', 'Enter');
}

/**
 * Sends `text` from the session's message box, as `send` does, and checks that the extension got it: its `chat-send`
 * line (docs/dev/e2e.md) comes within 10 s. Returns the frame it was sent from.
 *
 * Once, as the first scenario of a run, `permission-allow`'s first message never reached the stand-in: the transcript
 * showed the chat bar up, an empty box and no bubble for the message, which is how a page drawn anew looks, and the
 * stand-in recorded nothing (SA-250; not reproduced since, so the cause is not known). When no `chat-send` comes, the extension never had the message, so typing it
 * again cannot send it twice: it is sent once more from the page now in front, with a `note:` line that says whether
 * the first page was replaced (its frame detached), what its box held, and the workbench's state. A message the
 * extension did get is never sent again.
 *
 * A page drawn anew while the message is typed (its shape changed, as with the log's first tool call) can also
 * detach the frame between the typing and the Enter, and Playwright then fails the key with "Frame was detached"
 * (SA-466). That counts as a send that may not have gone: the same check decides.
 */
export async function sendChecked(ctx, text) {
  const since = events(ctx.s).at(-1)?.i ?? -1;
  const got = () => events(ctx.s, ctx.id).some((e) => e.i > since && e.event === 'chat-send');
  for (let attempt = 1; ; attempt++) {
    const frame = await transcript(ctx);
    await send(frame, text).catch((err) => {
      if (!/Frame (was|has been) detached|Execution context was destroyed|Cannot find context with specified id/.test(err.message)) throw err;
    });
    if (await waitFor('the extension to get the message', got, 10_000, 100).catch(() => false)) return frame;
    const detached = frame.isDetached();
    const box = detached ? null : await frame.$eval('#composer-input', (el) => el.value).catch((err) => `unreadable: ${err.message.slice(0, 80)}`);
    const where = `first page replaced: ${detached}; its box: ${JSON.stringify(box)}; the workbench: ${JSON.stringify(await workbenchState(ctx.page))}`;
    if (attempt === 2) throw new Error(`The extension never got the message "${text}", sent twice (${where})`);
    console.log(`     note: the extension never got the message "${text}" (${where}); sending it again`);
  }
}

/**
 * Clicks `selector` in the session's transcript. The page can be rebuilt (a new frame) while the click waits for its
 * element, for instance while a card waits beside an open diff editor (SA-222), and Playwright then fails the click
 * with "Frame was detached", or, when the page went just as the frame was found, "Cannot find context with specified
 * id" (SA-243). This finds the frame again and clicks there, unless the click was already performed when the frame
 * went, so a click that may have landed is never made twice.
 */
export async function click(ctx, selector, timeout = 30_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const frame = await transcript(ctx);
    try {
      return await frame.click(selector, { timeout: Math.max(1_000, end - Date.now()) });
    } catch (err) {
      const detached = /Frame (was|has been) detached|Execution context was destroyed|Cannot find context with specified id/.test(err.message);
      if (!detached || /performing click action/.test(err.message) || Date.now() > end) throw err;
    }
  }
}

/**
 * Waits until the session's transcript has `selector`, finding the frame again on each look, since the page can be
 * rebuilt while it waits (SA-222). Use it instead of `frame.waitForSelector`, which fails when its frame goes.
 */
export const waitInTranscript = (ctx, selector, what = selector, timeout = 10_000) =>
  waitFor(what, async () => !!(await (await transcript(ctx)).$(selector)), timeout);

/** True when the logged conversation (not the chat's pending part) shows `needle`. */
export const logged = async (ctx, needle) =>
  (await transcript(ctx)).evaluate((n) => [...document.querySelectorAll('.msg')].some((m) => !m.closest('#chat-live') && (m.textContent || '').includes(n)), needle);

/** The tab of the session's transcript in the editor area. */
export const tab = (ctx) => ctx.page.locator('.tabs-container .tab', { hasText: ctx.title }).first();

/**
 * Runs `fn` with the terminal stub staying up when it resumes a session (Continue in terminal's round trip, SA-218;
 * see makeSandbox), then lets it exit at once again, as every other scenario expects, whether `fn` passed or not.
 */
export async function withTerminalStayingUp(ctx, fn) {
  writeFileSync(ctx.s.terminalStayUp, '');
  try {
    return await fn();
  } finally {
    rmSync(ctx.s.terminalStayUp, { force: true });
  }
}

/** Markdown files open in the markdown preview, as a person can set in `workbench.editorAssociations` (SA-172). */
export const MARKDOWN_PREVIEW = { '*.md': 'vscode.markdown.preview.editor' };

/** How long `withEditorAssociations` waits for VS Code to report a change it wrote to settings.json. */
const EDITOR_ASSOCIATIONS_WAIT_MS = 30_000;
/** A pickup slower than this gets a `note:` line with the time it took. */
const EDITOR_ASSOCIATIONS_SLOW_MS = 2_000;

/**
 * Runs `fn` with `associations` as the test window's `workbench.editorAssociations` user setting, then removes the
 * setting again, whether `fn` passed or not. Each change returns once VS Code has read it from settings.json: the
 * Claude Code stub reports the setting as VS Code sees it (`editor-associations` events), and this waits for that
 * rather than for a fixed time.
 *
 * The change goes from the file through VS Code's file watcher to the configuration service and on to the stub in the
 * extension host, so a loaded machine slows every step. The wait used to be 10 s, and the removal timed out once in a
 * transcript run beside a sidebar run (SA-401). It is 30 s now, a pickup over 2 s gets a `note:` line with its time,
 * and a timeout says what the stub last reported and what settings.json holds. When `fn` itself failed, its error is
 * the one thrown, with a failed removal added to it, so a removal timing out after a broken scenario no longer hides
 * why the scenario broke.
 */
export async function withEditorAssociations(ctx, associations, fn) {
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const reported = () => events(ctx.s).filter((e) => e.event === 'editor-associations');
  const set = async (value) => {
    // The stub reports a change only once it has started, which its first `settings` line shows.
    await waitFor('the Claude Code stub to start', () => events(ctx.s).some((e) => e.event === 'settings'), 20_000);
    const since = reported().at(-1)?.i ?? -1;
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    if (value === undefined) delete settings['workbench.editorAssociations'];
    else settings['workbench.editorAssociations'] = value;
    const written = Date.now();
    writeFileSync(file, JSON.stringify(settings, null, 2));
    const want = JSON.stringify(value ?? {});
    const what = `VS Code to pick up workbench.editorAssociations = ${want}`;
    try {
      await waitFor(what, () => reported().some((e) => e.i > since && JSON.stringify(e.values) === want), EDITOR_ASSOCIATIONS_WAIT_MS);
    } catch (err) {
      const last = reported().at(-1);
      const seen = last ? `${JSON.stringify(last.values)}, ${last.i > since ? `${last.t - written} ms after the write` : 'before the write'}` : 'nothing';
      let now;
      try {
        now = JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))['workbench.editorAssociations'] ?? null);
      } catch (readErr) {
        now = `unreadable (${readErr.message})`;
      }
      throw new Error(`${err.message}; the stub last reported ${seen}; settings.json now has ${now}`);
    }
    const took = (reported().find((e) => e.i > since && JSON.stringify(e.values) === want)?.t ?? Date.now()) - written;
    if (took > EDITOR_ASSOCIATIONS_SLOW_MS) console.log(`     note: VS Code took ${took} ms to pick up workbench.editorAssociations = ${want}`);
  };
  await set(associations);
  let result;
  try {
    result = await fn();
  } catch (err) {
    const failure = err instanceof Error ? err : new Error(String(err));
    await set(undefined).catch((resetErr) => {
      failure.message += ` (and removing the editor associations afterwards failed: ${resetErr.message})`;
    });
    throw failure;
  }
  await set(undefined);
  return result;
}

/**
 * The two sides of VS Code's text diff editor, as `{ left, right }`, or null when none is open: the left (original)
 * side is its first `.view-lines` and the right (modified) side its last, whether the diff is inline or side by side.
 * Monaco draws spaces as no-break spaces; they come back as spaces.
 *
 * With `title`, only the diff editor in the editor group whose tab in front has `title` in it is read. Without it, the
 * first and last `.view-lines` in the whole window are, which is right only while one diff editor is open. A diff left
 * open in another group (as a second Open diff once was, SA-263) would otherwise be read in place of the one just
 * opened, so a scenario that opens more than one diff passes the title of the one it just opened.
 */
const textDiffSides = (page, title) =>
  page.evaluate((t) => {
    let scope = document;
    if (t) {
      const groups = [...document.querySelectorAll('.part.editor .editor-group-container')];
      scope = groups.find((g) => [...g.querySelectorAll('.tabs-container .tab.active')].some((tab) => (tab.textContent || '').includes(t)));
      if (!scope) return null;
    }
    const lines = [...scope.querySelectorAll('.monaco-diff-editor .view-lines')];
    if (!lines.length) return null;
    const text = (el) => (el.textContent || '').replace(/ /g, ' ');
    return { left: text(lines[0]), right: text(lines.at(-1)) };
  }, title);

/**
 * Whether the editor area shows VS Code's text diff editor with `needle` on its right (modified) side (textDiffSides,
 * `title` as there). A diff that opened in a custom editor, such as the markdown preview, has no `.monaco-diff-editor`.
 */
export async function textDiffShows(page, needle, title) {
  const sides = await textDiffSides(page, title);
  if (!sides) throw new Error(title ? `no text diff editor titled "${title}" is in front in its group` : 'no text diff editor is open');
  if (!sides.right.includes(needle)) throw new Error(`the diff's right side shows ${JSON.stringify(sides.right.slice(0, 200))}`);
  return true;
}

/** The text of the text diff editor's left (original) side, or '' when none is open (textDiffSides, `title` as there). */
export async function textDiffOriginal(page, title) {
  return (await textDiffSides(page, title))?.left ?? '';
}

/** Whether a markdown preview is open: a webview whose page has the preview's `.markdown-body`. */
export async function markdownPreviewOpen(page) {
  for (const f of page.frames()) {
    if (!f.isDetached() && (await f.$('.markdown-body').catch(() => null))) return true;
  }
  return false;
}

/**
 * Clicks `item`, an item (`.monaco-menu .action-item`) of a menu that is open, so that its action runs. Every e2e
 * click on a VS Code menu item goes through here.
 *
 * A menu item ignores `click`. It runs on `mouseup`, and only listens for it from 100 ms after it is drawn (VS Code's
 * menu.ts arms it with a `RunOnceScheduler`). A click that lands sooner only highlights the item, and the menu stays
 * open with nothing run (SA-104: a mouseup 0 or 50 ms after the item is drawn is ignored, one at 150 ms runs it; the
 * timer can run late while the window is busy). So the click waits 200 ms after the item shows.
 *
 * A menu closes as its action runs, so an item still showing after a click means the click was swallowed, and only
 * then is it clicked again. The menu is never opened again here: if a click did land, a second pick would run Resume,
 * Keep warm or Copy twice (SA-105). `ran`, when given, is the caller's own sign that the action ran (the palette
 * showing, say), and stops the clicks as soon as it is true. Returns the number of clicks it took.
 */
export async function clickMenuItem(item, { what = 'the menu item', ran, timeout = 10_000 } = {}) {
  const end = Date.now() + timeout;
  await item.waitFor({ state: 'visible', timeout });
  let clicks = 0;
  for (;;) {
    if (ran && (await ran())) return clicks;
    if (!(await item.isVisible())) {
      if (clicks) return clicks;
      throw Object.assign(new Error(`the menu closed before ${what} could be clicked`), { unclicked: true });
    }
    if (clicks && Date.now() > end) {
      throw new Error(`${what} still showed after ${clicks} click${clicks === 1 ? '' : 's'}: no click took effect`);
    }
    await sleep(200);
    // The item can go during the wait (the menu closed by something else); the check above says what that means.
    if (!(await item.isVisible())) continue;
    clicks++;
    await item.click({ timeout: Math.max(1_000, end - Date.now()) }).catch(() => undefined);
    await item.waitFor({ state: 'hidden', timeout: 1_000 }).catch(() => undefined);
  }
}

/**
 * Opens a context menu with `open` (a right-click) and clicks `item` in it (see clickMenuItem). When a menu or a question
 * closes, VS Code gives the keyboard back to the page a moment later. A menu opened before that closes again as the
 * keyboard leaves it, 3 times in 150 right-clicks made straight after Escape (SA-854). Nothing in it was clicked then,
 * so it is opened again, up to twice and with a `note:` line; a menu that never stays open still fails.
 */
export async function pickInMenu(open, item, what) {
  for (let again = 0; ; again++) {
    await open();
    try {
      return await clickMenuItem(item, { what });
    } catch (err) {
      if (!err.unclicked || again === 2) throw err;
      console.log(`     note: ${err.message}; opening it again`);
    }
  }
}

/** Right-clicks the session's card in the sidebar and picks `label` from the context menu (see pickInMenu). */
export async function sidebarMenu(ctx, label) {
  const side = await sidebar(ctx);
  const item = ctx.page.locator('.monaco-menu .action-item', { hasText: label }).first();
  await pickInMenu(() => side.click(`.card[data-id$=":${ctx.id}"]`, { button: 'right' }), item, `"${label}" in the sidebar menu`);
}

/**
 * Opens the Command Palette from View > Command Palette and waits for it to show, its input starting with `>`. The
 * menu is used rather than a key, which can be lost to the webview that has the keyboard. The click goes through
 * clickMenuItem. Unlike a context menu, View > Command Palette is opened again if it closed with no palette: opening
 * the palette twice does no harm. A picker left showing from before is not the palette, since its input has no `>`.
 */
export async function openCommandPalette(page) {
  const input = page.locator('.quick-input-widget .quick-input-box input').first();
  const open = async () => (await input.isVisible()) && (await input.inputValue()).startsWith('>');
  const item = page.locator('.monaco-menu .action-item', { hasText: 'Command Palette' }).first();
  const end = Date.now() + 20_000;
  let last = 'the View menu never showed Command Palette';
  for (;;) {
    if (await open()) return;
    const left = end - Date.now();
    if (left <= 0) throw new Error(`Timed out after 20000 ms waiting for View > Command Palette to open the palette (${last})`);
    try {
      if (!(await item.isVisible())) {
        await page.locator('.menubar .menubar-menu-button', { hasText: 'View' }).first().click({ timeout: Math.min(left, 5_000) });
      }
      const clicks = await clickMenuItem(item, { what: 'View > Command Palette', ran: open, timeout: Math.min(left, 10_000) });
      if (await waitFor('the palette', open, Math.min(Math.max(end - Date.now(), 0), 2_000), 100).catch(() => false)) return;
      last = `the menu closed after ${clicks} click${clicks === 1 ? '' : 's'} but no palette showed`;
    } catch (err) {
      last = err.message;
    }
  }
}

/** Waits for the in-page modal (window.dialogStyle custom) and returns it. */
export async function modal(ctx, text) {
  const box = ctx.page.locator('.monaco-dialog-box', { hasText: text }).first();
  await box.waitFor({ state: 'visible', timeout: 10_000 });
  return box;
}

/** Presses Space in the modal `box` as it came up, as a stray key would: its first button, `first`, has the keyboard (SA-647). */
export async function strayKey(ctx, box, first) {
  await waitFor(`the keyboard on ${first}`, () => box.evaluate((el, want) => el.contains(document.activeElement) && document.activeElement.textContent.trim() === want, first), 5_000);
  await ctx.page.keyboard.press('Space');
  await box.waitFor({ state: 'hidden', timeout: 5_000 });
}

/**
 * Runs `copy` (a click that copies something) and returns what it put on the clipboard. The clipboard is emptied
 * first, so text left there by an earlier step is never taken for the copy. Read in VS Code's main process
 * (`ctx.app`), the clipboard a person would paste from.
 */
export async function copied(ctx, copy, what = 'the copy') {
  await ctx.app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await copy();
  return waitFor(`${what} to reach the clipboard`, async () => (await ctx.app.evaluate(({ clipboard }) => clipboard.readText())) || undefined, 10_000);
}

/** Selects the whole text of the first element matching `selector` whose text has `needle`, as a drag over it would. */
export async function selectText(frame, selector, needle) {
  const found = await frame.evaluate(
    ([sel, n]) => {
      const el = [...document.querySelectorAll(sel)].find((e) => (e.textContent || '').includes(n));
      if (!el) return false;
      const range = document.createRange();
      range.selectNodeContents(el);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(range);
      return true;
    },
    [selector, needle],
  );
  assert(found, `no ${selector} with "${needle}" to select`);
}

export function assert(ok, message) {
  if (!ok) throw new Error(message);
}

// ---------- tooltips (SA-289) ----------
// Every page loads media/tooltip.js, which moves each `title` to `data-tip` as it appears and shows it in its own
// tooltip (`.sessions-tip`). A scenario reads what an element says on hover from `data-tip` (`el.dataset.tip`), never
// `title`, which the page no longer has. See docs/dev/tooltips.md.

/** The page's tooltip: whether it is open, its text, the side of its element it is on, and its box in page pixels. */
export async function tooltipState(frame) {
  const s = await frame.evaluate(() => {
    const t = document.querySelector('.sessions-tip');
    return t ? { open: !t.hidden, text: t.textContent, side: t.dataset.side || '' } : null;
  });
  assert(s, 'the page has no tooltip element: media/tooltip.js did not load');
  return { ...s, box: s.open ? await frame.locator('.sessions-tip').boundingBox() : null };
}

/** How long the pointer rests before a tooltip opens: VS Code's `workbench.hover.delay`, as the page was given it. */
export const tooltipDelay = (frame) => frame.evaluate(() => (document.body.dataset.hoverDelay ? Number(document.body.dataset.hoverDelay) : 500));

/** Moves the pointer to the point at fractions `fx`, `fy` of `box` (page pixels), in steps, as a hand does. */
const pointTo = (page, box, fx = 0.5, fy = 0.5, steps = 5) => page.mouse.move(box.x + box.width * fx, box.y + box.height * fy, { steps });

/**
 * Hovers `target` (a locator in `frame`) and checks the tooltip behaves as VS Code's hover does: not at once, then after
 * the delay with `text` (the element's `data-tip`, when not given), below the element and so below the pointer, and
 * with no native `title` left to show. It stays, without moving, while the pointer moves about the element and then
 * onto the tooltip, longer than the close grace; and it closes once the pointer goes to `away` (a locator with no
 * tooltip). Returns the element's and the tooltip's boxes.
 */
export async function checkTooltipHover(ctx, frame, target, away, text) {
  const { page } = ctx;
  await target.waitFor({ state: 'visible', timeout: 10_000 });
  const want = text ?? (await target.getAttribute('data-tip'));
  assert(want, 'the element has no tooltip');
  assert((await target.getAttribute('title')) === null, `the element still has a native title, which Chromium would show: ${want}`);
  const delay = await tooltipDelay(frame);
  // Start from somewhere with no tooltip.
  await pointTo(page, await away.boundingBox());
  await waitFor('no tooltip before the hover', async () => !(await tooltipState(frame)).open, 3_000);
  const el = await target.boundingBox();
  const at = Date.now();
  await pointTo(page, el);
  if (Date.now() - at < delay / 2) assert(!(await tooltipState(frame)).open, 'the tooltip opened at once, with no delay');
  const shown = await waitFor(`the tooltip "${want}" to open`, async () => {
    const s = await tooltipState(frame);
    return s.open && s.text === want ? s : undefined;
  }, delay + 5_000, 50);
  const pointerY = el.y + el.height / 2;
  assert(shown.side === 'below', `the tooltip opened ${shown.side} its element, with room below`);
  assert(shown.box.y >= el.y + el.height - 0.5, `the tooltip (top ${shown.box.y}) is not below its element (bottom ${el.y + el.height})`);
  assert(shown.box.y > pointerY, `the tooltip (top ${shown.box.y}) is not below the pointer (${pointerY})`);
  // About the element: it stays where it is.
  await pointTo(page, el, 0.9, 0.85);
  await pointTo(page, el, 0.1, 0.2);
  await sleep(400);
  const still = await tooltipState(frame);
  assert(still.open && still.text === want, 'the tooltip closed while the pointer was on its element');
  assert(Math.abs(still.box.x - shown.box.x) < 1 && Math.abs(still.box.y - shown.box.y) < 1, `the tooltip moved with the pointer: ${JSON.stringify([shown.box, still.box])}`);
  // Down across the gap and onto the tooltip, then a rest there longer than the grace.
  await page.mouse.move(el.x + Math.min(el.width / 2, 10), el.y + el.height - 1, { steps: 2 });
  await page.mouse.move(still.box.x + Math.min(still.box.width / 2, 20), still.box.y + still.box.height / 2, { steps: 6 });
  await sleep(600);
  const onTip = await tooltipState(frame);
  assert(onTip.open && onTip.text === want, 'the tooltip closed when the pointer moved onto it');
  // Off both: it closes.
  await pointTo(page, await away.boundingBox(), 0.5, 0.5, 8);
  await waitFor('the tooltip to close once the pointer left', async () => !(await tooltipState(frame)).open, 3_000);
  return { element: el, tooltip: shown.box };
}

/**
 * Moves focus with the keyboard (`keys`, pressed in turn, after a click on `start`), and checks that the element it
 * lands on shows its tooltip, below it, and that Escape closes the tooltip and leaves the focus where it was. Returns
 * the focused element's tooltip text.
 *
 * The page closes its tooltip, and drops one still waiting for the delay, when its window loses focus, as VS Code's
 * hover does. So another window taking the OS focus (another e2e run's VS Code, started while this one runs) between the
 * key and the delay leaves the element focused, with its focus ring, and no tooltip (SA-382). When the wait runs out
 * and the scenario's window has lost the OS focus, this takes it back and does the click and the keys once more, with
 * a `note:` line, as `waitForKeyboard` does. A timeout says whether the window had the OS focus, whether the page did,
 * and when the page's window lost focus: see `tooltipFocusState`.
 */
export async function checkTooltipFocus(ctx, frame, start, keys) {
  const { page } = ctx;
  const focusByKeys = async () => {
    // When the page's window loses focus from here on, which closes the tooltip or drops one still to come.
    await frame.evaluate(() => {
      window.__e2eBlurs = [];
      if (!window.__e2eBlurListening) {
        window.__e2eBlurListening = true;
        addEventListener('blur', () => window.__e2eBlurs.push(Date.now()));
      }
    });
    await start.click();
    for (const k of keys) await page.keyboard.press(k);
    return frame.evaluate(() => {
      window.__e2eFocused = document.activeElement;
      return { tip: document.activeElement?.getAttribute('data-tip') || '', at: Date.now() };
    });
  };
  let { tip, at } = await focusByKeys();
  assert(tip, `the keyboard focus landed on an element with no tooltip: ${await frame.evaluate(() => document.activeElement?.outerHTML.slice(0, 120))}`);
  const delay = await tooltipDelay(frame);
  const waitShown = () =>
    waitFor(`the tooltip "${tip}" to open for the focus`, async () => {
      const s = await tooltipState(frame);
      return s.open && s.text === tip ? s : undefined;
    }, delay + 5_000, 50);
  let shown;
  try {
    shown = await waitShown();
  } catch (err) {
    let last = err;
    if ((await windowHasFocus(ctx)) === false) {
      console.log(`     note: another window had the OS focus while waiting for the tooltip "${tip}"; taking it back`);
      await focusWindow(ctx);
      try {
        ({ tip, at } = await focusByKeys());
        assert(tip, 'the keyboard focus landed on an element with no tooltip, the second time');
        shown = await waitShown();
      } catch (again) {
        last = again;
      }
    }
    if (!shown) throw new Error(`${last.message}; ${JSON.stringify(await tooltipFocusState(ctx, frame, at))}`);
  }
  const el = await frame.locator(':focus').boundingBox();
  const clear = shown.side === 'above' ? shown.box.y + shown.box.height <= el.y + 0.5 : shown.box.y >= el.y + el.height - 0.5;
  assert(clear, `the tooltip is over its element: ${JSON.stringify({ tip: shown.box, el })}`);
  await page.keyboard.press('Escape');
  await waitFor('Escape to close the tooltip', async () => !(await tooltipState(frame)).open, 3_000);
  assert(await frame.evaluate(() => document.activeElement === window.__e2eFocused), 'Escape moved the focus');
  return tip;
}

/**
 * Why a tooltip for keyboard focus did not open, for `checkTooltipFocus`'s error message (SA-382). `windowFocused` is
 * whether the scenario's VS Code window has the OS focus now, as Electron's main process sees it (see `focusState`).
 * `pageFocused` is the page's `document.hasFocus()`. `pageBlurs` is each time the page's window lost focus from the
 * click on, in ms after the keys (`since`; negative before them). Each one closes the tooltip or drops one still
 * waiting: empty when it never lost focus. `stillFocused` is whether the element the keys focused still has the focus
 * in the page, and `tooltip` the page's tooltip now.
 */
async function tooltipFocusState(ctx, frame, since) {
  const page = await frame
    .evaluate(() => ({
      pageFocused: document.hasFocus(),
      pageBlurs: window.__e2eBlurs ?? 'not recorded',
      stillFocused: document.activeElement === window.__e2eFocused,
    }))
    .catch((err) => ({ page: err.message }));
  if (Array.isArray(page.pageBlurs)) page.pageBlurs = page.pageBlurs.map((t) => t - since);
  return {
    windowFocused: (await windowHasFocus(ctx)) ?? 'unknown',
    ...page,
    tooltip: await tooltipState(frame).then(({ open, text }) => ({ open, text }), (err) => err.message),
  };
}

/**
 * What a screen reader is told about the page, with the tooltips taken over and with every `title` put back as the
 * page wrote it, from Chromium's own accessibility tree (over CDP). Each is a list of `role|name|description` for
 * every node, sorted, with digits blanked so a clock ticking in between does not count, and icon-font glyphs (private-
 * use characters) left out of names. `checkTooltipAccessibility` compares them.
 */
export async function tooltipAccessibility(ctx, frame) {
  // A webview's page shares the CDP session of the frame VS Code wraps it in, which runs in a process of its own. The
  // tree is asked for there, by the page's own frame id.
  let cdp;
  const tried = [];
  for (let f = frame; !cdp; f = f.parentFrame()) {
    assert(f, 'no frame above the page has a CDP session');
    cdp = await ctx.page
      .context()
      .newCDPSession(f.parentFrame() ? f : ctx.page)
      .catch((err) => void tried.push(`${f.url()}: ${err.message.split('\n')[0]}`));
  }
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const ids = [];
  const urls = [];
  const walk = (t) => {
    urls.push(t.frame.url);
    if (t.frame.url === frame.url()) ids.push(t.frame.id);
    for (const c of t.childFrames || []) walk(c);
  };
  walk(frameTree);
  // VS Code writes the page into a frame inside its wrapper, which CDP lists under the wrapper's own URL: the one child.
  if (!ids.length && frameTree.frame.url !== frame.url() && frameTree.childFrames?.length === 1) ids.push(frameTree.childFrames[0].frame.id);
  assert(ids.length === 1, `${ids.length} frames have the page's URL (${frame.url()}), not one. Tried: ${JSON.stringify(tried)}; frames: ${JSON.stringify(urls)}`);
  const settle = () => frame.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const read = async () => {
    await settle();
    const { nodes } = await cdp.send('Accessibility.getFullAXTree', { frameId: ids[0] });
    return nodes
      .filter((n) => !n.ignored)
      .map((n) => `${n.role?.value ?? ''}|${(n.name?.value ?? '').replace(/[-]/g, '').trim()}|${n.description?.value ?? ''}`.replace(/\d+/g, '#'))
      .sort();
  };
  try {
    await cdp.send('Accessibility.enable');
    const after = await read();
    const counts = await frame.evaluate(() => {
      const tips = document.querySelectorAll('[data-tip]').length;
      window.__sessionsTooltip.pause();
      return { tips, titles: document.querySelectorAll('[title]').length };
    });
    let before;
    try {
      before = await read();
    } finally {
      await frame.evaluate(() => window.__sessionsTooltip.resume());
    }
    return { before, after, ...counts };
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/**
 * Checks `tooltipAccessibility`'s two trees are the same, and names the first differences when not. Returns how many
 * tooltips the page has, and the icon-only buttons whose title went from description to name (see below).
 */
export async function checkTooltipAccessibility(ctx, frame, what) {
  const { before, after, tips, titles } = await tooltipAccessibility(ctx, frame);
  assert(tips > 0 && tips === titles, `${what}: ${tips} tooltips, but ${titles} titles put back`);
  const left = [...before];
  const extra = [];
  for (const a of after) {
    const i = left.indexOf(a);
    if (i >= 0) left.splice(i, 1);
    else extra.push(a);
  }
  // The one change allowed: an icon-only button. Chromium named it by its icon font's glyph (a private-use character,
  // which `read` blanks) and so read its title as a description; now the title is its name (the user's choice). Only
  // the button role: any other role whose title moved from description to name is a change, and fails below.
  const named = [];
  for (let i = left.length - 1; i >= 0; i--) {
    const [role, name, description] = left[i].split('|');
    const j = role === 'button' && !name && description ? extra.indexOf(`${role}|${description}|`) : -1;
    if (j >= 0) {
      named.push(description);
      left.splice(i, 1);
      extra.splice(j, 1);
    }
  }
  const byRole = (list) => {
    const counts = {};
    for (const n of list) counts[n.split('|')[0]] = (counts[n.split('|')[0]] || 0) + 1;
    return JSON.stringify(counts);
  };
  assert(
    !left.length && !extra.length,
    `${what}: the accessibility tree changed (by role: ${byRole(left)} with titles only, ${byRole(extra)} with the tooltips only). With titles only: ${JSON.stringify(left.slice(0, 8))}; with the tooltips only: ${JSON.stringify(extra.slice(0, 8))}`,
  );
  console.log(`     note: ${what}: ${tips} tooltips; allowed differences by role: ${named.length ? `{"button":${named.length}}` : 'none'} (icon-only buttons now named by their tooltip, not by their icon's glyph)`);
  return { tips, named };
}
