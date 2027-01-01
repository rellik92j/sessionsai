// The in-view chat with a GitHub Copilot CLI session. Two ways to run it (docs/dev/copilot-chat.md):
//
// - Long-lived (SA-395): one `copilot --headless --no-auto-update --stdio` process per tab, Copilot CLI's SDK runtime,
//   kept until the tab's chat ends. Each message is a `session.send` to it; the session's records come back as
//   `session.event` notifications (src/copilotRuntime.ts). Tool permissions are asked of the chat, which answers them
//   by the tab's mode, or in Ask me shows a card for the user to answer (SA-390).
// - One process per message, the fallback when the runtime speaks a protocol version not tested here or does not start:
//   `copilot --resume=<id> --output-format json --stream on`, with the message on its stdin. Its stdout is the session's
//   own event records, one JSON object a line, ending with a `result`.
//
// Either way the records are the shapes events.jsonl holds (plus ephemeral deltas) with the log's ids, and each turn
// appends to the same session log. A new session's chat (New Session, Chat Here) starts one with its first message.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { randomUUID } from 'crypto';
import * as path from 'path';
import { AutoOnlyState, autoOnlyHolds, toolHint } from './sessionParser';
import { AllowScope, ChatChild, ChatMessage, ChatStatus, CopilotCard, ExecutableSpec, LiveChat, LivePiece, PermissionPiece, SessionChat, unsafeSessionIdReason } from './claudeChat';
import { onText } from './childOutput';
import { BackgroundTask, endedWithStopText, leftRunningText, runningTasks } from './copilotBackground';
import { GROUP_KILL_GRACE_MS, processRunning } from './copilotProcess';
import { isAgentMessage, isHiddenSkillMessage, refusesModel } from './copilotCliParser';
import { ASKS_USER, COPILOT_ASK_TOOL, CopilotForm, copilotForm, formReply, FormReply } from './copilotQuestions';
import { judgeText } from './copilotCard';
import {
  AnsweredBy,
  asksOnCard,
  CopilotRuntime,
  DECISION_CONTEXT,
  judgeAllows,
  outsidePath,
  PermissionAnswer,
  permissionAnswer,
  PermissionAsk,
  PRE_CHECK_REVISION,
  preCheckAnswer,
  RUNTIME_ARGS,
  sessionApproval,
  TESTED_PROTOCOL_VERSIONS,
  wireAnswer,
} from './copilotRuntime';
import { COPILOT_DENY_FEEDBACK, ENDED_DENY_MESSAGE, MAX_DENY_NOTE_CHARS } from './denyMessages';
import {
  asksToLeave,
  canChangeSettings,
  readSandbox,
  sameSandbox,
  SANDBOX_NOT_APPLIED,
  SANDBOX_OFF_NOTE,
  SandboxConfig,
  sandboxKeptNote,
  SandboxOnBy,
  sandboxOnNote,
  sandboxUnknownText,
  userSettingsFile,
} from './copilotSandbox';
import { applyTrusted, folderTrust, sessionSetup, SessionSetup, TRUST_WAIT_MS, TrustAnswer, trustedByEnvironment, trustFolder, userSettings } from './copilotTrust';
import { pathKey } from './diffPaths';
import { copilotFiles } from './proposedEdit';

/**
 * What the chat's picker offers:
 *   ask    reading and searching in the session's folder runs, and anything else asks the user on a card (SA-390). Only
 *          the long-lived runtime can ask. A process per message declines a request with no rule at once
 *          ("denied-no-approval-rule-and-could-not-request-from-user"), so a chat that falls back to it goes to read.
 *   assisted  as ask, but Copilot CLI has a model judge each request first, and one it approves runs with no card (SA-880)
 *   read   nothing granted: reading and searching in the session's folder still runs, edits and commands are declined
 *   edits  --allow-tool=write: file edits run as well; shell commands are still declined
 *   all    --allow-all-tools: everything runs without asking, shell commands included (paths stay limited to the folder)
 */
export const COPILOT_MODES = ['ask', 'assisted', 'read', 'edits', 'all'] as const;
export type CopilotMode = (typeof COPILOT_MODES)[number];

export const isCopilotMode = (v: unknown): v is CopilotMode => typeof v === 'string' && (COPILOT_MODES as readonly string[]).includes(v);

/** Ask me (SA-390), as Claude Code's own default is; SA-396 is to make it follow a setting. */
export const DEFAULT_COPILOT_MODE: CopilotMode = 'ask';

/** The tool allowances a mode passes to a process per message. Ask me and Assisted grant nothing, as read only does. */
export function copilotModeArgs(mode: CopilotMode): string[] {
  return mode === 'all' ? ['--allow-all-tools'] : mode === 'edits' ? ['--allow-tool=write'] : [];
}

/**
 * Whether `v` can go on a command line as `--model=<v>`: letters, digits, `.`, `_` and `-`, starting with a letter or
 * digit, at most 100 characters. Copilot CLI's model ids (`gpt-6.2-sol`, `claude-sonnet-5.5`, `auto`) all fit. A turn
 * runs through cmd.exe when copilot is a .cmd script that isn't npm's, so anything else (a space, `&`, `"`, `%`, `^`) is never passed.
 */
export const isCopilotModel = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(v);

/** What the tab says when a model id cannot be passed, and why. */
export function unsafeCopilotModel(model: string): string {
  return (
    `The model ${JSON.stringify(model.slice(0, 120))} has characters a shell could act on, so it is not put on a command line ` +
    `and Copilot CLI is not started. A model id may only have letters, digits, ".", "_" and "-".`
  );
}

/**
 * The validateInput of a box a Copilot CLI model id is typed into: undefined when the trimmed value is empty (an empty
 * box cancels, so it is never an error) or isCopilotModel takes it; otherwise the reason, shown under the box. An id
 * that is only too long says so on its own, so the user is not sent looking for a bad character.
 */
export function copilotModelInputError(value: string): string | undefined {
  const v = value.trim();
  // Read before the guard below, which narrows a refused `v` to never.
  const length = v.length;
  if (!v || isCopilotModel(v)) {
    return undefined;
  }
  if (length > 100) {
    return 'A model id is at most 100 characters.';
  }
  return 'A model id may only have letters, digits, ".", "_" and "-", and starts with a letter or digit.';
}

/**
 * Whether `v` can go on a line typed into a terminal as `--agent "<v>"` (SA-676). An agent's id is a file name, so it may
 * have more than a model's: letters, marks and digits in any script, spaces and `. _ - :` (`plugin:agent`), starting with a
 * letter, a digit or `_`, at most 100 characters. None of these acts in double quotes in PowerShell, cmd or a POSIX shell,
 * nor bare in a .cmd script; letters Windows turns into one that does are refused (unsafeShellPath). With `other`, for a
 * script that may put quotes of its own round it, it is one word (actsInOtherScript).
 */
export function isCopilotAgent(v: unknown, windows = process.platform === 'win32', other = false): v is string {
  return (
    typeof v === 'string' &&
    /^[\p{L}\p{N}_][\p{L}\p{M}\p{N} ._:-]{0,99}$/u.test(v) &&
    unsafeShellPath(v, windows) === undefined &&
    !(other && actsInOtherScript(v, 'word') !== undefined)
  );
}

/** Why `agent`, which isCopilotAgent refuses, cannot be an agent's name here. Shown under the box it is typed in. */
export function copilotAgentRule(agent: string, other = false): string {
  if ([...agent].length > 100) {
    return "An agent's name is at most 100 characters.";
  }
  return other && isCopilotAgent(agent)
    ? "An agent's name can't have a space here: copilot may run through a script that SessionsAI doesn't recognise."
    : 'An agent\'s name may only have letters, digits, spaces, ".", "_", "-" and ":", and starts with a letter, a digit or "_".';
}

/** What is said when an agent's name cannot be passed, and why. */
export function unsafeCopilotAgent(agent: string, other = false): string {
  return `The agent ${JSON.stringify(agent.slice(0, 120))} is not put on a command line, where a shell could act on it, and Copilot CLI is not started. ${copilotAgentRule(agent, other)}`;
}

/**
 * The reasoning-effort levels Copilot CLI's `--reasoning-effort` takes (1.0.123, SA-338), lowest first. Which of them a
 * model has depends on the model, and Copilot CLI lists that nowhere, so the chat's effort picker offers them all; a
 * level the model lacks is refused (refusesEffort). Auto takes none of them. No level is Default: no flag, so Copilot
 * CLI's own `effortLevel` setting decides, else the model's own default.
 */
export const COPILOT_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Whether `v` is one of COPILOT_EFFORTS, and so safe to pass as `--reasoning-effort`. */
export const isCopilotEffort = (v: unknown): v is string => typeof v === 'string' && (COPILOT_EFFORTS as readonly string[]).includes(v);

/**
 * Whether a failed turn's error says Copilot CLI refused the reasoning effort it was given: 1.0.123 prints
 * `Error: Model "auto" does not support reasoning effort configuration (requested: "low").` as plain text on stderr for
 * Auto. A model that lacks one level is assumed to be refused with the same phrase. CSI sequences are taken out first.
 */
export function refusesEffort(text: string): boolean {
  return /does not support reasoning effort/i.test(text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''));
}

/**
 * The command line of one turn. The message itself goes on stdin, which Copilot CLI takes as the prompt when it is
 * piped: no quoting, no length limit, and nothing a shell shim could rewrite. The `=` forms keep each value in one
 * argument whatever it starts with. `model` adds `--model=<model>`; none leaves the model to Copilot CLI. A model
 * isCopilotModel refuses is never added (CopilotChat refuses the turn before it gets here). `effort` adds
 * `--reasoning-effort=<level>` last (SA-338), only for a level isCopilotEffort takes, and never with `--model=auto`,
 * which refuses every level. With no `sessionId` there is no `--resume`: Copilot CLI starts a new session (New
 * Session, Chat Here, SA-336).
 */
export function copilotChatArgs(sessionId: string | undefined, mode: CopilotMode, model?: string, effort?: string): string[] {
  const passedModel = model && isCopilotModel(model) ? model : undefined;
  return [
    ...(sessionId ? [`--resume=${sessionId}`] : []),
    '--output-format',
    'json',
    '--stream',
    'on',
    ...copilotModeArgs(mode),
    ...(passedModel ? [`--model=${passedModel}`] : []),
    ...(isCopilotEffort(effort) && !(passedModel && isAutoModel(passedModel)) ? [`--reasoning-effort=${effort}`] : []),
  ];
}

/**
 * The command line of Continue in terminal for a Copilot CLI session (SA-335): `--resume <id>`, then `--model <model>`
 * when the tab has one picked. A .cmd script runs the terminal's process through cmd.exe too, so a model
 * isCopilotModel refuses is left out and the terminal starts on Copilot CLI's own model; none (Default) passes none.
 */
export function copilotTerminalArgs(sessionId: string, model?: string): string[] {
  return ['--resume', sessionId, ...(model && isCopilotModel(model) ? ['--model', model] : [])];
}

/**
 * The `--reasoning-effort <level>` of a Copilot CLI command line typed into a terminal (Send with a model and effort,
 * Continue in New Session; SA-388). Empty for no level (Default), for a level isCopilotEffort refuses (it would be typed
 * into a shell), and for Auto, which refuses every level: `copilot --model auto --reasoning-effort low` exits at once
 * with `Model "auto" does not support reasoning effort configuration`.
 */
export function copilotEffortArgs(model: string | undefined, effort: string | undefined): string[] {
  return isCopilotEffort(effort) && !(model && isAutoModel(model)) ? ['--reasoning-effort', effort] : [];
}

/** Whether a failed turn's error says Copilot CLI refused `model` (the session parser reads refusals in logs too). */
export { refusesModel };

/** Whether `model` is Copilot CLI's Auto, which picks a model per turn. */
export function isAutoModel(model: string): boolean {
  return model.trim().toLowerCase() === 'auto';
}

/**
 * The `--name` Continue in Copilot CLI gives the new session: `Continued: <title>` with the title reduced to characters
 * that are literal inside double quotes in PowerShell, cmd (and a .cmd script's plain `%*`) and POSIX shells. The title
 * comes from session data (a first prompt, a summary, a rename) and is typed into a terminal, so `$(…)`, a backtick,
 * `%VAR%` or `!` would be acted on by the shell. Letters, marks, digits, spaces and `. , : ; - _ ( ) [ ] / + = ? @ ' # &`
 * are kept, `&` not on Windows; curly quotes (which close a string in PowerShell) become `'`, en and em dashes `-`, and
 * anything else, line breaks included, a space. A title with nothing left gives a bare `Continued`.
 *
 * On Windows the quotes round the name do not always hold (SA-541). Git Bash starts a .cmd script, npm's shim too, with
 * `cmd /c`. When the script's folder has a space, its path is in quotes as well, and cmd then drops the first and the
 * last quote of the whole line. That moves every quoted text on the line out of its quotes, and what follows a `&` runs.
 * It is the only kept character that matters there: cmd finds no script at the cut path, so no `IF` block is open for a
 * `)` to end, and `, ; =` only split arguments. A message with `&` goes in a file (copilotMessageNeedsFile), and a path
 * with one is refused (unsafeShellPath).
 *
 * `( ) , ; =` are kept because the name always has a space, after `Continued:`: PowerShell and Git Bash give a script its
 * quotes back only round text with one, and without them a `)` can run a command (see ACTS_BARE). That is enough for a
 * script that passes `%*` on as it is, as npm's and pnpm's do. It is not for one that puts its own quotes round `%*` or
 * `%1`: with `set "args=%*"` in an `IF` block, a title such as `x ) else calc (` would run a command. So with `other`, for
 * a script that may do that, the name is one word, `Continued-Fix-the-login` (oneWordName, SA-565).
 *
 * Some letters and marks look like shell characters and become them when Windows "best-fits" Unicode to an ANSI code
 * page (U+02BA and U+030E to `"`, U+02CB and U+0300 to a backtick, U+01C3 to `!`, U+02C6 and U+0302 to `^`, U+01C0 to
 * `|`, U+02B9 and U+02BC to `'`). Copilot CLI reads wide-character argv, so none of them reaches a shell as one, but a
 * copilotCommand wrapper that reads ANSI argv and starts a shell itself could convert them. They become spaces, with
 * the rest of the modifier-letter quote, accent and bar family. So does a stray diaeresis U+0308, which OEM code pages
 * 437 and 862 best-fit to `"`. The title is NFC-normalized first, so a decomposed accented letter (e + U+0301, or
 * u + U+0308) is kept as one letter. Variation selectors and zero-width joiners are dropped, so an
 * emoji leaves no invisible remainder. The name is capped at SESSION_NAME_MAX characters, cut at a word boundary
 * where there is one, so a long rename cannot push the line past cmd's 8191-character limit.
 *
 * `/` is kept, although Git Bash rewrites an argument that looks like a POSIX path (`"/x"` or `"a=/b"` reaches node as
 * a Windows path; see copilotMessageNeedsFile). The name is safe from that only because it always starts with the
 * plain words `Continued: ` (SESSION_NAME_PREFIX), which Git Bash never reads as a path, so `Continued: /x` and
 * `Continued: a=/b` come through unchanged (one word keeps no `/`). A name that could start with the title, or with `/`,
 * `-` or `=`, would have to drop `/`.
 *
 * Out of scope: a terminal running a legacy double-byte code page (Shift-JIS, GBK, Big5), where the second byte of a
 * kept letter can be 0x5C (`\`) or 0x60 (a backtick). VS Code terminals are UTF-8, where every byte of a non-ASCII
 * character is 0x80 or above and so can never be a shell character.
 */
export function copilotSessionName(title: string, windows = process.platform === 'win32', other = false): string {
  const safe = title
    .normalize('NFC')
    .replace(/[‘’‚‛“”„‟]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/̈/g, ' ')
    .replace(/[ǀǃʹ-ʿ˂-ˏ̀-̂̎]/g, ' ')
    .replace(/[︀-️‍]/g, '')
    .replace(/[^\p{L}\p{M}\p{N} .,:;\-_()[\]/+=?@'#&]/gu, ' ')
    .replace(/&/g, windows ? ' ' : '&')
    .replace(/\s+/g, ' ')
    .trim();
  const name = safe ? capSessionName(`${SESSION_NAME_PREFIX}${safe}`) : 'Continued';
  return other ? oneWordName(name) : name;
}

/** What every copilotSessionName with a title starts with. It keeps a `/` and a `)` in it safe (see there). */
export const SESSION_NAME_PREFIX = 'Continued: ';

/**
 * The first character of `p` that makes it unsafe to type into a terminal inside double quotes, or undefined when
 * there is none. Continue in Copilot CLI, and Resume with a message when the message goes in a file, type a folder
 * under the temp folder into a shell (`--add-dir "<dir>"`, and a prompt naming a file there), so the path must be
 * literal in PowerShell, cmd and POSIX shells. It must also survive an npm .cmd shim: PowerShell re-quotes an argument
 * for a .cmd file only when it has whitespace, so a space-free `--add-dir` value reaches cmd.exe bare, where `&`, `|`,
 * `<`, `>` and `^` act. The path is tested as it is and never rewritten, since it has to name the real folder.
 *
 * An allowlist: letters, marks and digits in any script, space, and `. - _ : / ( ) [ ] + @ # ~ '`, with `\` only on
 * Windows (in POSIX double quotes it can escape the next character). Everything else is refused: `$`, `%`, `!`, a
 * backtick, `"`, `&`, `|`, `<`, `>`, `^`, `;`, `,`, `=`, control characters and line breaks, and curly quotes (which
 * close a string in PowerShell).
 *
 * Of the letters and marks, only those Windows best-fits to a shell character are refused (see copilotSessionName):
 * on every platform U+01C0, U+01C3, U+02BA, U+02C6, U+02CB, U+0300, U+0302 and U+030E, which the ANSI code pages map;
 * and on Windows also U+0306, U+0308, U+030C, U+0327, U+20DD and U+3007, which only OEM code pages (437, 857, 862) map,
 * to `"`, `^`, `,` or a tab. A macOS path never goes through best-fit, so a decomposed `ü` there passes. Other modifier
 * letters pass, such as the ʻokina U+02BB in a Hawaiian name. The acute accent U+0301 is kept, unlike in
 * copilotSessionName: a path cannot be NFC-normalized, and a decomposed `é` (as macOS may store it) must still pass.
 *
 * `(` and `)` are allowed, though a path with no space reaches a script bare and a `)` there ends an `IF ( … )` block
 * that has `%*` in it, as in pnpm's template and npm's old shim (npm's shim now has none). For a command to follow, cmd
 * must also split the text, at `, ; =` or a space: the first three are refused here, and a path with a space gets quotes.
 * So such a path runs nothing there (SA-541), but it can stop such a script from starting, with a syntax error in the
 * terminal. A script that puts its own quotes round `%*` or `%1` can leave a path with a space outside them, and one that
 * hands its arguments to PowerShell runs what is in a bracket. So with `other`, for a script that may do either, a path is
 * held to more (actsInOtherScript, SA-565). What is given back is then a character or a word.
 */
export function unsafeShellPath(p: string, windows = process.platform === 'win32', other = false): string | undefined {
  for (const ch of p) {
    const refused =
      ch === '\\'
        ? !windows
        : ANSI_BEST_FIT.test(ch) || (windows && OEM_BEST_FIT.test(ch)) || !/^[\p{L}\p{M}\p{N} .\-_:/()[\]+@#~']$/u.test(ch);
    if (refused) {
      return ch;
    }
  }
  return other ? actsInOtherScript(p, 'path') : undefined;
}

/** Letters and marks the Windows ANSI code pages best-fit to a shell character (see unsafeShellPath). */
const ANSI_BEST_FIT = /[\u01C0\u01C3\u02BA\u02C6\u02CB\u0300\u0302\u030E]/;
/** Letters and marks only the Windows OEM code pages (437, 857, 862) best-fit to `"`, `^`, `,` or a tab. */
const OEM_BEST_FIT = /[\u0306\u0308\u030C\u0327\u20DD\u3007]/;

/**
 * What cmd.exe acts on in a .cmd or .bat script's argument that has no quotes round it, beyond what it acts on in any: it
 * splits at `, ; =`, and a `)` ends an `IF ( … )` block that has `%*` in it, so an `else` and a command can follow, as in
 * `x)else,calc`. An argument with no space gets there without quotes, even when it was typed with them: PowerShell, Git
 * Bash and VS Code's terminal put them only round one with a space.
 *
 * One with a space is in quotes only in a script that passes `%*` on as it is, as npm's and pnpm's do. A script written by
 * hand may put its own quotes round it, as in `set "args=%*"` or `if "%1"==""`. Those pair with the ones already there and
 * leave the text outside, where a `)`, or plain words after an `if`, can still run a command. actsInOtherScript is for that.
 */
export const ACTS_BARE = /[(),;=]/;

/**
 * What goes on the line of a Windows script that may put quotes of its own round its arguments (SA-565), decided here for
 * both Claude Code and Copilot CLI: a character or word of `arg` that keeps it off, or undefined. This comes on top of what
 * any script's argument is held to (unsafeShellPath, copilotMessageNeedsFile, unsafeInScript). Which scripts these are is
 * for claudeCommand and typedThroughOtherScript to say.
 *
 * - A `word` is anything SessionsAI did not write itself and that is no path: a message (scriptMessageNeedsFile keeps off
 *   more for Claude Code), a name, an agent, a model, an effort level. It may have no space. A word with no space, bracket,
 *   quote or other character that cmd.exe or PowerShell acts on is harmless wherever a script puts its quotes, so this
 *   needs no list of the ways a script can do it.
 * - A `path` has to name the real folder, so it may have a space, but nothing that could act outside quotes: a bracket
 *   (PowerShell runs what is in it), what cmd.exe splits at (a `;` ends a command in PowerShell, and `==` compares), or
 *   next to a space a word an `if` compares with, as in `C:\a NEQ b calc`. The fixed text that names a file is held to the
 *   same.
 *
 * A message that is kept off goes in a file, a name becomes one word (oneWordName), and an agent, a model or a path is
 * refused.
 */
export function actsInOtherScript(arg: string, kind: 'word' | 'path'): string | undefined {
  const space = /\s/.exec(arg)?.[0];
  if (kind === 'word') {
    return space;
  }
  return (ACTS_BARE.exec(arg) ?? (space === undefined ? null : /\b(?:EQU|NEQ|LSS|LEQ|GTR|GEQ)\b/i.exec(arg)))?.[0];
}

/** `name` as one word for such a script's line: its letters, marks, digits, `.` and `_`, and a `-` for the rest. */
export function oneWordName(name: string): string {
  const kept = [...name].map((ch) => (/[\p{L}\p{M}\p{N}._]/u.test(ch) && !characterNeedsFile(ch) ? ch : '-')).join('');
  return kept.replace(/-+/g, '-').replace(/^-|-$/g, '') || 'Session';
}

/** The longest Copilot CLI message typed inline, in UTF-16 code units; a longer one goes through a file. */
export const INLINE_MESSAGE_MAX = 500;

/**
 * Whether Resume with a message must put a Copilot CLI message in a file rather than type it on the shell line as
 * `-i "<message>"`. The terminal may run PowerShell, cmd, bash or zsh on any platform (Git Bash on Windows), so the
 * allowlist is the same everywhere: a message goes inline only when it is at most INLINE_MESSAGE_MAX long and has only
 * characters that no shell acts on inside double quotes. On Windows, where `copilot` can be a .cmd script, one with no
 * space is held to more, since it reaches the script without its quotes (ACTS_BARE). The file carries anything else
 * unchanged.
 *
 * Inline: letters, marks and digits in any script, space, and `. , : ; ? - _ ( ) [ ] @ # + = ~ '`. Everything else
 * goes through the file, notably `/` (Git Bash rewrites an argument that looks like a POSIX path before node sees it:
 * `"/review the diff"` arrives as `C:/Program Files/Git/review the diff`, and `"a=/b"` as `a=B:/`), `!` (history
 * expansion in interactive bash and zsh, Git Bash included), `\` (an
 * escape in POSIX double quotes, and a trailing one escapes the closing quote), `"` and curly quotes (curly double
 * quotes close a string in PowerShell), `$`, a backtick and `%` (expansion), `& | < > ^` (a second command or a
 * redirect in cmd), tabs, control characters and line breaks. The letters and marks Windows best-fits to a shell
 * character go through the file too, both the ANSI and the OEM sets unsafeShellPath refuses, whatever the platform.
 *
 * `( ) , ; =` are literal to cmd in a message with a space when the script passes `%*` on as it is: the message is in
 * quotes there, or, from Git Bash with a script in a folder with a space, no script starts for them to matter in (see
 * copilotSessionName). In a script that puts its own quotes round `%*` or `%1` they are not: with `set "args=%*"` in an
 * `IF` block, `x ) else calc` would run a command. So with `other`, for a script that may do that, only a message of one
 * word goes inline (actsInOtherScript, SA-565). `?` does not glob inside double quotes, and is literal to cmd.
 */
export function copilotMessageNeedsFile(message: string, windows = process.platform === 'win32', other = false): boolean {
  if (other && actsInOtherScript(message, 'word') !== undefined) {
    return true;
  }
  const bare = windows && !message.includes(' ');
  return message.length > INLINE_MESSAGE_MAX || (bare && ACTS_BARE.test(message)) || [...message].some(characterNeedsFile);
}

/** Whether the one character `ch` puts a Copilot CLI message in a file, wherever it stands in it (copilotMessageNeedsFile). */
export function characterNeedsFile(ch: string): boolean {
  return ANSI_BEST_FIT.test(ch) || OEM_BEST_FIT.test(ch) || !/^[\p{L}\p{M}\p{N} .,:;?\-_()[\]@#+=~']$/u.test(ch);
}

/** `ch`, a character or a word, as a message names it: in quotes, or as its code point when it does not show by itself. */
export function shownCharacter(ch: string): string {
  if (ch === ' ') {
    return 'a space';
  }
  if (ch.length > 1 && /^\w+$/.test(ch)) {
    return `the word "${ch}"`;
  }
  return /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(ch) ? `"${ch}"` : `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * What Continue in Copilot CLI or Resume with a message says when unsafeShellPath refuses the temp folder `dir`; with
 * `other`, when it does so only because of the script `copilot` may be.
 */
export function unsafeHandoffFolder(dir: string, ch: string, other = false): string {
  if (other) {
    return (
      `The temporary folder ${dir} has ${shownCharacter(ch)}. Copilot CLI may run through a script here that SessionsAI doesn't ` +
      'recognise, where part of that path could run as a command, so nothing is typed into a terminal and Copilot CLI is not started. ' +
      'To start it, set claudeSessions.copilotCommand to the full path of copilot.exe, or point the TEMP and TMP environment variables at another folder.'
    );
  }
  return (
    `The temporary folder ${dir} has ${shownCharacter(ch)}, which a shell could act on, so nothing is typed into a terminal and ` +
    `Copilot CLI is not started. The folder comes from the TEMP and TMP environment variables (TMPDIR on macOS and ` +
    `Linux): point them at a folder whose path has only letters, digits, spaces and . - _ ( ) to use it.`
  );
}

/** The longest `--name` copilotSessionName gives, in characters (code points). */
export const SESSION_NAME_MAX = 120;

function capSessionName(name: string): string {
  const chars = Array.from(name);
  if (chars.length <= SESSION_NAME_MAX) {
    return name;
  }
  // A cut just before a combining mark would leave its base letter bare, so back up past the marks and the letter
  // they belong to. The "Continued: " prefix has no marks, so this never reaches it.
  let end = SESSION_NAME_MAX;
  while (end > 0 && /\p{M}/u.test(chars[end])) {
    end--;
  }
  const cut = chars.slice(0, end).join('');
  // When the next character is a space the cut is already at a word boundary. Otherwise go back to the last space,
  // as long as that keeps more than the "Continued:" prefix; one long word is cut where it is.
  const space = chars[SESSION_NAME_MAX] === ' ' ? cut.length : cut.lastIndexOf(' ');
  return (space > 'Continued:'.length ? cut.slice(0, space) : cut).trim();
}

/**
 * Why a Copilot CLI session id cannot go on a command line, or undefined when it can. The id is the session's folder
 * name under session-state (a UUID when Copilot CLI made it), and it goes onto a shell's command line unquoted: cmd.exe
 * for a .cmd shim in Chat here, the terminal's shell for Resume. A folder named `x&calc` would run calc, so anything
 * beyond letters, digits, `_`, `-` and `.` is refused before a process starts. So is an id that starts with `-`:
 * `--resume` takes an optional value, so Copilot CLI 1.0.123 reads the id after it as an option of its own (SA-587).
 * Chat here's `--resume=<id>` would not be, but the rule is one for every start.
 */
export function unsafeCopilotSessionId(sessionId: string): string | undefined {
  const why = unsafeSessionIdReason(sessionId, 'Copilot CLI');
  return (
    why &&
    `This GitHub Copilot CLI session's id, ${JSON.stringify(sessionId)}, ${why.has}, ` +
      `so it is not put on a command line and Copilot CLI is not started. ${why.rule} The id is the session's folder ` +
      `name under Copilot's session-state folder, which Copilot CLI names with a UUID, so something else made or ` +
      `renamed it.`
  );
}

/** What the tab says when `mode` cannot work, since the chat runs a process per message, which has no way to ask. */
const noAsking = (mode: CopilotMode): string =>
  `Copilot CLI can't ask for approval that way: ${mode === 'assisted' ? 'Assisted' : 'Ask me'} is not available, and this chat is in Read only.`;
/** What a session that stays as it was opened has of the user's and the repository's (openRuntimeSession). */
const OWN_ONLY = 'so this chat has only your own skills and custom agents.';
/** The permission mode in which Copilot CLI asks about each tool call, so that the permission button answers it. */
const ASKING_MODE = 'manual';
/** The one in which it has a model judge each of them first, and still asks. */
const ASSISTED_MODE = 'assisted';
/** Its other modes, as its terminal names them. */
const TERMINAL_MODES: Record<string, string> = { 'allow-all': 'Allow All', assisted: 'Assisted' };
/** `mode` is undefined when Copilot CLI didn't say which one the session was in before it was cleared. */
const inTerminal = (mode: string | undefined): string =>
  `In the terminal, this session ${mode ? `runs with ${TERMINAL_MODES[mode] ?? 'its own'} permissions` : 'may run with permissions of its own'}.`;
const terminalModeNote = (mode: string | undefined): string =>
  `${inTerminal(mode)} Here, the permission button decides what Copilot asks you. The terminal keeps its setting.`;
/** The same once Assisted has been used here, which the session's log keeps: the terminal's own mode is not put back. */
const terminalModeLost = (mode: string | undefined): string =>
  `${inTerminal(mode)} Using Assisted here changes that: once you pick another mode or end this chat, the session asks about everything there too, until you change it with /permissions.`;
/** The session's log still says Assisted, and no process is there to change it. `next`: the message that puts it back, if one does. */
const leftAssistedText = (next?: string): string =>
  'Copilot CLI ended before it could take this session out of Assisted, so the session still runs with Assisted permissions in the terminal. ' +
  (next ? `${next} changes that. You can also type /permissions manual there.` : 'To change that, type /permissions manual there.');
const ASSISTED_REFUSED =
  "Copilot CLI didn't turn on Assisted permissions for this session. Your organization's policy may not allow them. This chat is in Ask me instead.";
const ASSISTED_TOO_OLD = 'Assisted needs Copilot CLI 1.0.129 or later. This chat is in Ask me instead.';
const NOT_SWITCHED =
  "Copilot CLI didn't switch this session to the permission button's setting, so your message wasn't sent. " +
  'Type /permissions manual in the session in a terminal, or update Copilot CLI, then send it again.';
const noAskingPicked = (mode: CopilotMode): string => `Each message of this chat runs in a Copilot CLI process of its own. ${noAsking(mode)}`;

export const COPILOT_EXECUTABLE: ExecutableSpec = {
  base: 'copilot',
  tool: 'GitHub Copilot CLI',
  setting: 'claudeSessions.copilotCommand',
  extraDirs: [],
  // npm installs Copilot CLI as a .cmd shim on Windows. The chat starts what npm's names itself (shimProgram). Any other
  // runs through cmd.exe: it gets only fixed flags and the session id, and the message on stdin, so cmd.exe has nothing
  // to rewrite, and Stop kills the whole process tree.
  shims: 'shell',
};

/**
 * What a declined tool call says in the chat, by mode: what to pick to let it run. `asks`: the turn ran on the
 * long-lived runtime, where Ask me shows cards (SA-390) and a mode applies from the next tool call.
 */
function declinedText(tool: string, mode: CopilotMode, asks: boolean): string {
  if (asks) {
    const why =
      asksOnCard(mode)
        ? 'Copilot CLI asked in a way the chat could not show on a card.'
        : mode === 'read'
          ? 'Read only does not allow it. "Ask me" asks you first; "Allow edits" lets file edits run; "Allow all tools" lets commands run too. A change applies from the next tool call.'
          : mode === 'edits'
            ? 'Allow edits lets only file edits in the session\'s folder run. "Ask me" asks you first; "Allow all tools" lets commands run too. A change applies from the next tool call.'
            : 'Allow all tools keeps to the session\'s folder, and leaves web addresses and some other requests out. "Ask me" asks you first, from the next tool call.';
    return `Declined ${tool}: ${why}`;
  }
  const next = mode === 'read' ? '"Allow edits" lets file edits run; "Allow all tools" lets commands run too' : '"Allow all tools" lets it run';
  return `Declined ${tool}: Copilot CLI cannot ask for approval here, and the chat's tool setting does not allow it. ${next}, from the next message.`;
}

/** What the chat says of tools whose request to leave the sandbox a mode declined. No other mode lets them. */
const sandboxDeclinedText = (tools: string, many: boolean): string =>
  `Declined ${tools}: ${many ? 'they' : 'it'} asked to run outside the sandbox. "Ask me" shows you such requests, from the next tool call.`;

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Whether a record is the user's own message, which says that the session has taken it. Not so: a subagent's brief
 * (`agentId` on the record), a message the CLI writes for itself (the empty one with a `source` after a context
 * rollover, SA-134), a hidden skill injection (SA-363), and another agent's message to the main agent (SA-386). Taken
 * for the user's, one of those would keep a message that never arrived out of the box.
 */
function isUserMessageRecord(ev: unknown): boolean {
  const r = obj(ev);
  const d = obj(r?.data) ?? {};
  return r?.type === 'user.message' && !str(r.agentId) && !(str(d.source) && !str(d.content)) && !isHiddenSkillMessage(d) && !isAgentMessage(d);
}

/** Whether one line of a turn's output is that record; anything else, garbage included, is not. */
function isUserMessage(line: string): boolean {
  try {
    return isUserMessageRecord(JSON.parse(line));
  } catch {
    return false;
  }
}

function inputText(args: unknown): string {
  if (typeof args === 'string') {
    return args;
  }
  try {
    return JSON.stringify(args ?? {}, null, 2);
  } catch {
    return '';
  }
}

/** A tool call's one-line hint: the usual input fields, or the first line of a free-form input (apply_patch). */
function hintOf(args: unknown): string | undefined {
  if (typeof args === 'string') {
    const line = args.split(/\r?\n/).find((l) => l.trim() && !/^\*\*\* Begin/.test(l));
    return line?.trim().slice(0, 140) || undefined;
  }
  return toolHint(args);
}

/**
 * A Copilot CLI turn as it streams in. Pieces carry the `id` of the record that finishes them (user.message,
 * assistant.message, assistant.reasoning), which is the same id the session log gives that record, so a piece goes
 * once the log has it and the transcript above shows it.
 */
export class CopilotLive extends LiveChat {
  protected logKey = 'id';
  /** The mode of the running turn, for what a declined tool says. */
  mode: CopilotMode = DEFAULT_COPILOT_MODE;
  /** The running turn is on the long-lived runtime, which can ask (SA-390). */
  asks = false;
  /** Calls a card has declined (SA-390): the card says so, so no note explains them. */
  private readonly cardDenied = new Set<string>();
  /** Calls the mode kept in the sandbox (noteKeptIn), whose note is not the one of other declined calls. */
  private readonly keptIn = new Set<string>();
  /**
   * The model the last turn's replies came from, as Copilot CLI reported it: an `assistant.message`'s `model`, or the
   * one Auto chose (`session.auto_mode_resolved`). For the model picker's tooltip.
   */
  reportedModel?: string;
  /**
   * How many `session.todos_changed` records the chat has had (SA-389). The record is ephemeral and empty (1.0.123):
   * it says only that the session's to-do database changed, so the tab reads the database again when this moves.
   */
  todosChanged = 0;

  /** Applies one parsed stdout line; true when the pieces changed. Unknown types and shapes are skipped. */
  applyCopilot(line: unknown): boolean {
    const ev = obj(line);
    const d = obj(ev?.data);
    if (!ev || typeof ev.type !== 'string' || !d) {
      return false;
    }
    // A subagent's counts too (not checked whether its to-dos go to the same database; a read too many costs little).
    if (ev.type === 'session.todos_changed') {
      this.todosChanged++;
      return true;
    }
    // A subagent's own records (`agentId`) are not the main agent's reply: the transcript shows its run as a card, from
    // the log (SA-343).
    if (str(ev.agentId)) {
      return false;
    }
    const id = str(ev.id);
    const answered = ev.type === 'assistant.message' ? str(d.model) : ev.type === 'session.auto_mode_resolved' ? str(d.chosenModel) : undefined;
    if (answered?.trim()) {
      this.reportedModel = answered.trim();
    }
    switch (ev.type) {
      case 'user.message': {
        // One that is not the user's is nobody's bubble. A queued bubble is never the one taken: only the running
        // turn's message is on its way.
        if (!isUserMessageRecord(ev)) {
          return false;
        }
        const p = this.pieces.find((x) => x.kind === 'user' && !x.uuid && !x.queued);
        if (p && p.kind === 'user' && id) {
          p.uuid = id;
          return true;
        }
        return false;
      }
      case 'assistant.message_start': {
        const messageId = str(d.messageId);
        if (!messageId || this.textPiece(messageId)) {
          return false;
        }
        this.pieces.push({ kind: 'text', id: this.nextId++, text: '', messageId, streaming: true });
        return false;
      }
      case 'assistant.message_delta': {
        const messageId = str(d.messageId);
        const delta = str(d.deltaContent);
        if (!messageId || !delta) {
          return false;
        }
        let p = this.textPiece(messageId);
        if (!p) {
          p = { kind: 'text', id: this.nextId++, text: '', messageId, streaming: true };
          this.pieces.push(p);
        }
        p.text += delta;
        return true;
      }
      case 'assistant.reasoning_delta': {
        const reasoningId = str(d.reasoningId);
        if (!reasoningId || this.pieces.some((x) => x.kind === 'thinking' && x.messageId === reasoningId)) {
          return false;
        }
        this.pieces.push({ kind: 'thinking', id: this.nextId++, text: '', messageId: reasoningId, streaming: true });
        return true;
      }
      case 'assistant.reasoning': {
        const p = this.pieces.find((x) => x.kind === 'thinking' && x.messageId === str(d.reasoningId));
        if (p && p.kind === 'thinking') {
          p.streaming = false;
          p.uuid = id;
          return true;
        }
        return false;
      }
      case 'assistant.tool_call_delta': {
        const callId = str(d.toolCallId);
        if (!callId) {
          return false;
        }
        const p = this.toolPiece(callId, str(d.toolName));
        if (p.streaming && typeof d.inputDelta === 'string') {
          p.input += d.inputDelta;
        }
        return true;
      }
      case 'assistant.message':
        return this.message(d, id);
      case 'tool.execution_start': {
        const callId = str(d.toolCallId);
        if (!callId) {
          return false;
        }
        const p = this.toolPiece(callId, str(d.toolName));
        if (!p.hint) {
          p.hint = hintOf(d.arguments);
        }
        return true;
      }
      case 'tool.execution_complete': {
        const p = this.pieces.find((x) => x.kind === 'tool' && x.toolUseId === str(d.toolCallId));
        if (!p || p.kind !== 'tool') {
          return false;
        }
        const error = obj(d.error);
        if (d.success === true && !error) {
          p.status = 'ok';
        } else if (error?.code === 'denied' || error?.code === 'rejected' || this.cardDenied.has(p.toolUseId ?? '')) {
          p.status = 'denied';
          // A call the user denied on a card is explained there; `rejected` is only ever the user's own no.
          if (error?.code === 'denied' && !this.cardDenied.has(p.toolUseId ?? '') && !this.keptIn.has(p.toolUseId ?? '')) {
            this.noteDeclined('mode', p.name);
          }
        } else {
          p.status = 'failed';
        }
        p.streaming = false;
        return true;
      }
      case 'session.error': {
        const message = str(d.message)?.trim();
        if (!message) {
          return false;
        }
        // The log records it too (the transcript shows it once read), so it goes with the turn.
        this.pieces.push({ kind: 'notice', id: this.nextId++, text: message, tone: 'error', expire: true });
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * One note for the calls declined since the last message, naming each tool once, and one of its own for those that asked
   * to leave the sandbox. It stays until the next message, like an error: what to pick to let the call run is worth
   * reading after the reply has landed in the transcript.
   */
  private noteDeclined(why: 'mode' | 'sandbox', tool: string): void {
    let d = this.declined[why];
    if (!d || !this.pieces.includes(d.piece)) {
      const piece = { kind: 'notice' as const, id: this.nextId++, text: '', tone: 'info' as const };
      this.pieces.push(piece);
      this.declined[why] = d = { piece, tools: [] };
    }
    if (!d.tools.includes(tool)) {
      d.tools.push(tool);
    }
    const names = d.tools.length > 1 ? `${d.tools.slice(0, -1).join(', ')} and ${d.tools[d.tools.length - 1]}` : d.tools[0];
    d.piece.text = why === 'sandbox' ? sandboxDeclinedText(names, d.tools.length > 1) : declinedText(names, this.mode, this.asks);
  }

  /**
   * The mode declined a request to leave the sandbox. Noted as it is answered: a shell command that is kept in ends as
   * one that ran, so its result says nothing of it. A subagent's call has no row here to name.
   */
  noteKeptIn(ask: PermissionAsk & { toolCallId?: unknown }): void {
    const callId = str(ask.toolCallId);
    const call = callId ? this.pieces.find((p) => p.kind === 'tool' && p.toolUseId === callId) : undefined;
    if (callId) {
      this.keptIn.add(callId);
    }
    this.noteDeclined('sandbox', call?.kind === 'tool' ? call.name : str(ask.toolName)?.trim() || String(ask.kind));
  }

  /**
   * A permission request for the user to answer on a card (SA-390). The card names the tool of the call that asks, when
   * its row is here; a subagent's call has none, so its request says what it can. False for a request already carded.
   */
  addCard(requestId: string, ask: Record<string, unknown>, card: CopilotCard, blockedPath?: string): boolean {
    if (this.pieces.some((p) => p.kind === 'permission' && p.requestId === requestId)) {
      return false;
    }
    const toolUseId = str(ask.toolCallId);
    const tool = toolUseId ? this.pieces.find((p) => p.kind === 'tool' && p.toolUseId === toolUseId) : undefined;
    this.pieces.push({
      kind: 'permission',
      id: this.nextId++,
      requestId,
      toolName: tool?.kind === 'tool' ? tool.name : str(ask.toolName)?.trim() || card.kind,
      input: ask,
      toolUseId,
      description: str(ask.intention)?.trim() || undefined,
      blockedPath,
      state: 'pending',
      copilot: card,
    });
    return true;
  }

  /** A form for the user to fill in on a question card. False for one already carded. */
  addQuestions(requestId: string, data: Record<string, unknown>, form: CopilotForm): boolean {
    if (this.pieces.some((p) => p.kind === 'permission' && p.requestId === requestId)) {
      return false;
    }
    this.pieces.push({
      kind: 'permission',
      id: this.nextId++,
      requestId,
      toolName: COPILOT_ASK_TOOL,
      input: data,
      toolUseId: str(data.toolCallId),
      questions: form.questions,
      message: form.message,
      state: 'pending',
      copilot: { kind: COPILOT_ASK_TOOL },
    });
    return true;
  }

  /** Settles a card as allowed or denied; a denied call's row says declined at once, and stays so. */
  settleCard(card: PermissionPiece, allowed: boolean, extra: Partial<PermissionPiece> = {}): void {
    Object.assign(card, extra);
    card.state = allowed ? 'allowed' : 'denied';
    if (!allowed && card.toolUseId) {
      this.cardDenied.add(card.toolUseId);
      const tool = this.pieces.find((p) => p.kind === 'tool' && p.toolUseId === card.toolUseId);
      if (tool?.kind === 'tool') {
        tool.status = 'denied';
      }
    }
  }

  /**
   * Whether the log has the result of the call `toolCallId`, a `tool.execution_complete` record naming it, so that an
   * answered card goes once the transcript above shows its call, as a Claude Code card does (SA-227). Other records name
   * the call too (its request, its start), so each line with the id is parsed and its type checked.
   */
  protected resultLogged(toolCallId: string | undefined, logText: string): boolean {
    if (!toolCallId) {
      return false;
    }
    const needle = `"toolCallId":${JSON.stringify(toolCallId)}`;
    let at = logText.indexOf(needle);
    while (at !== -1) {
      const newline = logText.indexOf('\n', at);
      const end = newline === -1 ? logText.length : newline;
      try {
        const rec = obj(JSON.parse(logText.slice(logText.lastIndexOf('\n', at) + 1, end)));
        if (rec?.type === 'tool.execution_complete' && obj(rec.data)?.toolCallId === toolCallId) {
          return true;
        }
      } catch {
        // A line still being written: the next read has it.
      }
      at = newline === -1 ? -1 : logText.indexOf(needle, end);
    }
    return false;
  }

  /** A new turn starts: its declined calls get a note of their own. */
  markSent(): void {
    super.markSent();
    this.declined = {};
  }

  private declined: { [why in 'mode' | 'sandbox']?: { piece: Extract<LivePiece, { kind: 'notice' }>; tools: string[] } } = {};

  private textPiece(messageId: string) {
    const p = this.pieces.find((x) => x.kind === 'text' && x.messageId === messageId && !x.uuid);
    return p && p.kind === 'text' ? p : undefined;
  }

  private toolPiece(callId: string, name: string | undefined) {
    let p = this.pieces.find((x) => x.kind === 'tool' && x.toolUseId === callId);
    if (!p || p.kind !== 'tool') {
      p = { kind: 'tool', id: this.nextId++, name: name ?? 'tool', input: '', toolUseId: callId, status: 'running', streaming: true };
      this.pieces.push(p);
    }
    return p;
  }

  /** A finished assistant message: its text and the tool calls it makes, all under the record's id. */
  private message(d: Record<string, unknown>, id: string | undefined): boolean {
    const messageId = str(d.messageId);
    const content = str(d.content) ?? '';
    let changed = false;
    const text = messageId ? this.textPiece(messageId) : undefined;
    if (text) {
      text.text = content || text.text;
      text.streaming = false;
      text.uuid = id;
      changed = true;
    } else if (content.trim()) {
      this.pieces.push({ kind: 'text', id: this.nextId++, text: content, messageId, uuid: id, streaming: false });
      changed = true;
    }
    for (const raw of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
      const req = obj(raw);
      const callId = str(req?.toolCallId);
      if (!req || !callId) {
        continue;
      }
      const p = this.toolPiece(callId, str(req.name));
      p.name = str(req.name) ?? p.name;
      p.input = inputText(req.arguments);
      p.hint = hintOf(req.arguments);
      p.streaming = false;
      p.uuid = id;
      p.messageId = messageId;
      changed = true;
    }
    return changed;
  }

  /** The session took the running turn's message (its record is `id`) and gave it back: its bubble is as before that. */
  giveBack(id: string | undefined): void {
    for (const p of this.pieces) {
      if (id && p.kind === 'user' && p.uuid === id) {
        p.uuid = undefined;
      }
    }
  }

  /** The running turn's message never reached the session (Stop before it was taken): its bubble goes. */
  dropInFlight(): void {
    this.pieces = this.pieces.filter((p) => !(p.kind === 'user' && !p.uuid && !p.queued));
  }

  /**
   * The turn is over: nothing streams any more, and what never got an id goes at the next log read, answered cards
   * included. A card still open is a background subagent's, which goes on without the turn: it stays.
   */
  endTurn(): void {
    for (const p of this.pieces) {
      if ('streaming' in p) {
        p.streaming = false;
      }
      if (p.kind === 'tool' && p.status === 'running') {
        // Stopped, or the process died, before the call finished.
        p.status = 'failed';
      }
      if (p.kind === 'permission' ? p.state !== 'pending' : p.kind !== 'notice' && !p.uuid && !(p.kind === 'user' && p.queued)) {
        p.expire = true;
      }
    }
  }
}

/** What a process starting now gets besides the chat's own arguments (CopilotChatOptions.startWith). */
export interface CopilotStart {
  /** Arguments that go first, after the program's own (CopilotProgram). */
  args: string[];
  /** Variables for its environment, each in place of the one it would inherit. */
  env?: Readonly<Record<string, string>>;
}

/**
 * Where copilot is: the program, the arguments that go before any other (the file node runs, for npm's shim), and `shell`
 * when it is a Windows script that runs through cmd.exe.
 */
export interface CopilotProgram {
  exe: string;
  args?: string[];
  shell?: boolean;
}

/** One turn's process; `shell` as in CopilotProgram, `env` as in CopilotStart. */
export type CopilotSpawner = (
  exe: string,
  args: string[],
  cwd: string | undefined,
  shell: boolean,
  env?: Readonly<Record<string, string>>,
) => ChatChild;

export interface CopilotChatOptions {
  /**
   * The session each turn resumes. None for a new session's tab (SA-336): the first turn starts one (no `--resume`),
   * and once the session has taken that turn's message, its id (from `session.start`, else the `result` line) is the
   * chat's own, every later turn resumes it, and onSessionId is told.
   */
  sessionId?: string;
  /** A new session's first turn named the session it started, and the session took its message (SA-336). */
  onSessionId?: (sessionId: string) => void;
  /** Where to start a turn's process: the program and the session's folder; or why it cannot. */
  launch: () => (CopilotProgram & { cwd?: string }) | { error: string };
  mode: CopilotMode;
  /** The model each turn passes as `--model`; none leaves it to Copilot CLI. */
  model?: string;
  /**
   * Copilot CLI refused `refused`, the model a turn passed: the chat is back on `now` (the model of its last turn that
   * went through, else none), and the tab's picker should show that.
   */
  onModelRefused?: (refused: string, now: string | undefined) => void;
  /**
   * The reasoning effort each turn passes as `--reasoning-effort` (SA-338); none leaves it to Copilot CLI. Never passed
   * with the model `auto`.
   */
  effort?: string;
  /**
   * Copilot CLI refused `refused`, the level a turn passed, for the model it ran on (`model`, none for Default): the
   * chat is back on Default effort, and the tab's effort picker should show that.
   */
  onEffortRefused?: (refused: string, model: string | undefined) => void;
  /** Models the session log already saw Copilot CLI refuse (SessionInfo.refusedModels): a refusal never goes back to one. */
  refusedModels?: string[];
  /**
   * What the session log (SessionInfo.autoOnlyState), or this tab's earlier chat, says of refused models and Auto
   * (SA-371): the chat starts from it. Both facts are kept, so a refusal no Auto turn has followed yet is not lost.
   */
  autoOnlyState?: AutoOnlyState;
  /**
   * The chat's AutoOnlyState changed (SA-371), with whether the account may allow only Auto now (autoOnly): the tab
   * keeps both for its model picker's hint and its next chat.
   */
  onAutoOnly?: (state: AutoOnlyState, on: boolean) => void;
  /**
   * A turn is about to start its process (SA-371): the tab notes how far its copy of the log went then, so whatever
   * the chat says of that turn gives way to any log with records written after it started.
   */
  onTurnStart?: () => void;
  /**
   * A turn's `session.skills_loaded` event (SA-339), with its `data` as written: the skills Copilot CLI loaded for the
   * session's folder, which the tab's `/` menu follows.
   */
  onSkillsLoaded?: (data: unknown) => void;
  /**
   * What every process the chat starts gets, the runtime and each process per message alike: the agent vault server's
   * `--additional-mcp-config` (SA-431), and the variable that has the session read the vault's rules (SA-523). Asked at
   * each start, so a changed setting applies to the next process; `shell` says the process starts through cmd.exe,
   * which quotes nothing.
   */
  startWith?: (shell: boolean) => CopilotStart;
  /**
   * Asks the user whether to trust `folder`, which Copilot CLI doesn't (SA-691); undefined when the question was closed
   * without an answer. Without it nobody is asked, and such a folder stays untrusted.
   */
  askTrust?: (folder: string) => Promise<TrustAnswer | undefined>;
  /** Assisted can't be had here: the chat is in Ask me now, and the tab's next chat should start there too. */
  onNoAssisted?: () => void;
  /** `folder` was added to Copilot CLI's own list of trusted folders, as the user answered. */
  onRemembered?: (folder: string) => void;
  /**
   * A session in `folder` is set up: whether it has what the folder's repository holds, or only the user's own, and the
   * skill folders it has without trust.
   */
  onFolderTrust?: (folder: string, trusted: boolean, skillFolders: readonly string[]) => void;
  /** The environment the processes inherit, for tests. */
  env?: NodeJS.ProcessEnv;
  /** A `session.mcp_server_status_changed` record (SA-431), with its `data` as written: an MCP server's status. */
  onMcpStatus?: (ev: unknown) => void;
  spawn: CopilotSpawner;
  /** Ends commands by the process ids of their shells, with all they started (copilotProcess.killCommandTrees). */
  killTrees?: (pids: number[]) => Promise<void>;
  /** Whether a process has the id now, for tests. */
  isRunning?: (pid: number) => boolean;
  /**
   * The chat has ended and left something, which `text` says: a command it had running may go on (leftRunningText), as it
   * did not end in time, or its process id may be another program's by now, which is not ended; or the session is still in
   * Assisted for the terminal (stillAssisted).
   */
  onLeft?: (text: string) => void;
  /**
   * Run every turn through one long-lived runtime process (SA-395), falling back to a process per message when its
   * protocol version is not one tested here (TESTED_PROTOCOL_VERSIONS) or it does not start. Off: a process per message.
   */
  runtime?: boolean;
  onChange: () => void;
  /** Messages taken back unsent (Stop, a process that would not start), for the message box. */
  onUnsent: (texts: string[]) => void;
  log: (line: string) => void;
  /** The timers a kill waits on; the real ones unless a test passes a fake clock. */
  clock?: ChatClock;
}

export interface ChatClock {
  setTimeout: (f: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const realClock: ChatClock = {
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** How long to wait for the exit after a kill before giving up on hearing it. */
export const KILL_WAIT_MS = 2000;
/**
 * How long after a kill whose exit was never heard its process may still take its message. On macOS and Linux a
 * stopped turn gets SIGTERM and only gets SIGKILL GROUP_KILL_GRACE_MS later, so until then a copilot slow to stop can
 * still read stdin; after the SIGKILL it gets as long again as any kill's exit. Windows kills at once (taskkill /F),
 * so the same wait is only longer than it needs to be there.
 */
export const HAND_BACK_WAIT_MS = GROUP_KILL_GRACE_MS + KILL_WAIT_MS;
/**
 * How long after a process's exit its turn waits for the rest of its stdout. Node can report the exit before the last
 * of the output has been read, so a turn ends at 'close' (exited, and its pipes closed); this caps the wait when
 * something else, such as a process copilot started, still holds a pipe open.
 */
export const STDIO_DRAIN_MS = 250;
/** Window close: how long a running turn may carry on before it is stopped. */
const TURN_GRACE_MS = 1500;
/** How long the runtime gets to answer its `connect` before the chat gives up on it and runs a process per message. */
export const RUNTIME_CONNECT_MS = 60_000;
/** How long a turn Stop asked the runtime to abort gets to end before the runtime is killed. */
export const ABORT_WAIT_MS = 3000;
/** How long the runtime gets to exit after the chat asks it to shut down, before it is killed. */
export const RUNTIME_CLOSE_MS = 3000;
/**
 * How long a sent message that Copilot CLI has not taken yet may still come after `assistant.idle`, which can belong to
 * a turn of Copilot's own that ended just as the message went out.
 */
export const TAKEN_WAIT_MS = 4000;
/** How long the runtime gets to say whether a message it is asked for could be taken back (withdrawMessage). */
export const WITHDRAW_WAIT_MS = 2000;
/** How long the runtime gets to say what it has running in the background. */
export const TASKS_WAIT_MS = 2500;
/** Ending a chat: how long stopping what runs in the background may take before the runtime is shut down all the same. */
export const TASKS_STOP_MS = 1900;
/** The same as the window closes, when VS Code gives the extension only a few seconds for this and the shutdown after it. */
export const TASKS_STOP_CLOSING_MS = 1200;
/** Stop: how long ending the reply's commands may take before the abort is sent all the same. */
export const TREES_STOP_MS = 1600;
/** The same as the window closes. */
export const TREES_STOP_CLOSING_MS = 800;
/**
 * How long either may take, but as the window closes, once the ending of the processes has begun. A busy computer can need
 * more than TREES_STOP_MS for its taskkill (seen), and an abort or shutdown before that has read the tree ends the shells
 * first, so that what they ran goes on.
 */
export const TREES_KILL_MS = 6000;
/**
 * Window close: when a runtime still there is killed, whatever step it is at. VS Code ends the extension host 5 s after it
 * asks it to stop, and nothing would kill the runtime after that.
 */
export const CLOSING_KILL_MS = 4300;
/** How often the chat looks whether the process of a detached command is still there (watchDetached). */
export const DETACHED_LOOK_MS = 1000;

/** How long the runtime gets for each request about the session's permission mode (followModeButton). */
export const MODE_WAIT_MS = 5000;
/** How long it gets for each request about the sandbox (followSandbox). */
export const SANDBOX_WAIT_MS = 5000;

/** What the tab says of a message the runtime accepted and then never took. */
const NOT_TAKEN = 'Copilot CLI did not take the message. It is back in the message box.';
/** The same when it did not say either whether it had the message. */
const MAYBE_SENT = "Copilot CLI didn't say whether it took your message, so it may have been sent. If it wasn't, it comes back to the message box, at the latest when the chat ends.";

/** The answer to a form: filled in, cancelled by the user, or nobody there to answer it. */
type FormResult = { action: 'accept'; content: FormReply['content'] } | { action: 'cancel' | 'decline' };

/** Why a message was not sent, in words for the tab as they are. */
class NotSent extends Error {}

/** The sandbox a message is to run in. `kept`: the settings say `off` or have other `rules` now, which has to wait. */
interface WantedSandbox {
  config: SandboxConfig;
  kept?: 'off' | 'rules';
}

/**
 * A request for the running turn's message back. `sent`: its turn ended with the message counted as sent, whose record is
 * `record`; an answer after that can still say that it was not.
 */
interface Withdrawal {
  sent?: boolean;
  record?: string;
}

/** One runtime process (SA-395) and what the chat knows of it. */
interface RuntimeProc {
  rt: CopilotRuntime;
  /** The session's folder it runs in, which permission answers measure paths against. */
  cwd?: string;
  /** Resolves once the process has exited (or a kill's exit was given up on). */
  exit: Promise<void>;
  /** The process is gone; safe to call more than once. */
  gone: (why: string, code: number | null, signal: string | null) => void;
  exited: boolean;
  /** A graceful shutdown was asked for. */
  closing?: boolean;
  /** The handshake has answered with a tested version. */
  ready?: boolean;
  /** It has said `assistant.idle` of the main agent, so it does so at the end of every turn. */
  tellsIdle?: boolean;
  /** This chat killed it. */
  killed?: boolean;
  /** Closing: the commands not known to have ended. */
  mayRun?: BackgroundTask[];
}

/** The main agent's records that show Copilot CLI at work, so also that it started a turn itself (beginOwnTurn). */
const WORKING = new Set<unknown>(['assistant.turn_start', 'assistant.message_start', 'assistant.message', 'tool.execution_start']);

/** A stopped turn given up on before its exit was heard (see CopilotChat.handBacks). */
interface StaleTurn {
  text: string;
  /** The start of a line it had not finished printing. */
  stdout: string;
  timer: unknown;
  /** Which turn it was (CopilotChat.turns as it started). */
  turn: number;
  /** A new session's turn (SA-336): the id it named, before or after it was given up on. */
  newId?: string;
  /** It took its message (after all, or in time with its new session not named yet), and waits only to name that session. */
  taken?: boolean;
}

/** A wait that is given up in time (CopilotChat.timeLimit). */
interface TimeLimit {
  restart: (ms?: number) => void;
  clear: () => void;
}

/** Names a detached command and its process, for the looks at it. */
const detachedKey = (t: BackgroundTask): string => `${t.id} ${t.pid}`;

/** The id a new session's turn names: `session.start` first, the `result` line at the end (SA-336). */
function namedSessionId(ev: unknown): string | undefined {
  const type = obj(ev)?.type;
  const named = type === 'session.start' ? str(obj(obj(ev)?.data)?.sessionId) : type === 'result' ? str(obj(ev)?.sessionId) : undefined;
  return named?.trim() || undefined;
}

/**
 * One chat with a Copilot CLI session, one turn at a time; a message typed during a turn waits (shown as queued) until
 * the turn has ended. With `runtime`, every turn goes to one long-lived runtime process (SA-395): Stop asks it to abort
 * the turn, and ending the chat shuts it down once a running turn has finished. Otherwise, or when the runtime cannot
 * be used, each message is a process of its own: Stop kills it, and ending the chat lets it finish and starts no more.
 */
export class CopilotChat implements SessionChat {
  readonly live = new CopilotLive();
  private child?: ChatChild;
  private queue: string[] = [];
  private busy = false;
  private disposed = false;
  /** Stop killed the running turn: its exit is no error. */
  private stopping = false;
  private stdout = '';
  /** The last lines that were not JSON (Copilot CLI prints its errors as text) and of stderr, for a failed turn. */
  private tail: string[] = [];
  private lastTurn?: ChatStatus['lastTurn'];
  private inFlight?: string;
  /** The session took the running turn's message (its user.message record came back). */
  private taken = false;
  private started = 0;
  /** Resolves when the running turn's process has exited. */
  private exited?: Promise<void>;
  private onExited?: () => void;
  /**
   * Stopped turns given up on before their exit was heard, whose message copilot had not taken. Each message goes back
   * to the box once its process can no longer take it: at its exit, or HAND_BACK_WAIT_MS after the kill. A
   * user.message from that process first means it took the message after all, and it stays sent. A new session's first
   * turn that took its message in time but had not named its session is kept here too, for its result line (SA-336).
   */
  private handBacks = new Map<ChatChild, StaleTurn>();
  /** Counts the turns started, so a stopped new-session turn knows whether a later one has started since (SA-336). */
  private turns = 0;
  /** Processes whose exit has been heard, while what is left of their stdout drains. */
  private exitHeard = new WeakSet<ChatChild>();
  private readonly clock: ChatClock;
  lastActivity = 0;
  mode: CopilotMode;
  /** The model the next turn passes as `--model`; none leaves it to Copilot CLI. */
  model: string | undefined;
  /** The running turn's `--model`, if it passed one. */
  private turnModel?: string;
  /** The reasoning effort the next turn passes as `--reasoning-effort` (SA-338); none leaves it to Copilot CLI. */
  effort: string | undefined;
  /** The running turn's `--reasoning-effort`, if it passed one. */
  private turnEffort?: string;
  /** The `session.error` messages the running turn printed, to tell a refused model from other failures. */
  private turnErrors: string[] = [];
  /** The model the session was set to as the running turn resumed it, before its `--model` (session.resume's selectedModel). */
  private turnSessionModel?: string;
  /** The model of this chat's last turn that went through (`model` none: Default); unset before one has. */
  private okModel?: { model: string | undefined };
  /**
   * Models known to be refused on this account, lower-cased: the log's (refusedModels) and each this chat saw refused,
   * less any a turn went through on since. A refusal never sends the chat back to one of them (SA-368).
   */
  private refused: Set<string>;
  /** A model other than Auto was refused, and no turn went through on one since (SA-371). */
  private explicitRefused: boolean;
  /** An Auto turn went through since that refusal (SA-371). */
  private autoWorked: boolean;
  /** The session each turn resumes; none until a new session's first turn has started one and it took the message. */
  private sessionId?: string;
  /** The id the running turn's new session was given (`session.start`, else `result`), not bound yet (SA-336). */
  private newId?: string;
  /** The running turn's new session id could not go on a command line, so it is not taken. */
  private newIdRefused = false;
  /** The runtime process while one is up (SA-395). */
  private proc?: RuntimeProc;
  /** This chat runs a process per message: the runtime spoke a version not tested here, or did not start. */
  private perMessage = false;
  /**
   * The session the runtime has open, and the model and effort it is set to as far as this chat knows. `trusted` is what
   * it gets in a trusted folder, until that is settled (followFolderTrust); `skillFolders` are those it has without trust.
   * `sandbox` is the one it was given, none when that isn't sure, and `wanted` the one of the message that opened it.
   */
  private rtSession?: {
    id: string;
    model?: string;
    effort?: string;
    trusted?: SessionSetup['trusted'];
    skillFolders: readonly string[];
    sandbox?: SandboxConfig;
    wanted?: WantedSandbox;
    /** The mode a resume in the terminal brings back, but for wroteAssisted: `unknown` when Copilot CLI didn't say. */
    ownMode?: string;
    /** This chat has put it in Assisted, or may have (syncAssisted). */
    assisted?: boolean;
  };
  /**
   * The log says Assisted because this chat did, over another mode: `manual` has to go back (leaveAssisted). Kept past a
   * runtime that exited, as the session comes back in Assisted then.
   */
  private wroteAssisted = false;
  /** The tab has said so since the last message, with no process there to change it (stillAssisted). */
  private stillAssistedNoted = false;
  /** The change to or from Assisted under way, and the ones after it (syncAssisted). */
  private syncing: Promise<void> = Promise.resolve();
  /** The tab has said that the session's mode in the terminal is not the one here (followModeButton). */
  private modeNoted = false;
  /** The same of a mode the terminal does not get back (terminalModeLost). */
  private modeLostNoted = false;
  /** The sandbox the user's settings have turned on and this chat's last message ran in, also in an earlier process. */
  private sandbox?: SandboxConfig;
  /** What the tab last said of the sandbox, and of a change to it that waits (followSandbox). */
  private sandboxNoted?: SandboxOnBy;
  private keptNoted?: WantedSandbox['kept'];
  /** Ends the wait for the user's answer about the folder, as if the question had been closed. */
  private stopAsking?: () => void;
  /** The running runtime turn's `session.send` has gone out; before that, Stop ends the turn without asking. */
  private rtSent = false;
  /** The runtime has answered that `session.send`: an `assistant.idle` from now on can be this turn's. */
  private rtAccepted = false;
  /** The id the runtime gave that message. */
  private rtMessageId?: string;
  /** The id of the record that said it was taken. */
  private rtRecordId?: string;
  /** Waits for a sent message to be taken after all (TAKEN_WAIT_MS). */
  private takenTimer?: unknown;
  /**
   * The runtime was asked for the running turn's message back (withdrawMessage): no answer yet, it gave it back, or it
   * did not, or could not say.
   */
  private recall?: 'asked' | 'back' | 'no';
  private recallTimer?: unknown;
  private withdrawal?: Withdrawal;
  /**
   * The main agent went idle since the runtime accepted the message, and has done nothing since. `taken`: after it took
   * the message, so that the turn that ended is the message's own.
   */
  private rtIdle?: { taken: boolean; aborted: boolean };
  /** The runtime has answered this turn's `session.abort`: a message not taken by then never will be. */
  private rtAborted = false;
  /** Messages the tab said may have been sent (MAYBE_SENT), until it is known. */
  private maybeSent: string[] = [];
  /** The running turn is one Copilot CLI started itself (beginOwnTurn). */
  private ownTurn = false;
  /** What Copilot CLI had running in the background when last asked (readBackground). */
  private background: BackgroundTask[] = [];
  /** The detached commands among them, and for each (detachedKey) whether its process was there at every look so far. */
  private detached: BackgroundTask[] = [];
  private readonly thereSoFar = new Map<string, boolean>();
  private lookTimer?: unknown;
  /** The window is closing (dispose), so there is less time for everything. */
  private windowCloses = false;
  /** The list is being read, and whether something changed meanwhile, so that it is read again. */
  private readingTasks?: { again?: boolean };
  private abortTimer?: unknown;
  /** The requests waiting on a card (SA-390), by request id: which process and session the answer goes to. */
  private readonly asked = new Map<string, { proc: RuntimeProc; sessionId: string; ask: PermissionAsk }>();
  /** The same for the questions waiting on a card, which no permission mode answers. */
  private readonly questions = new Map<string, { proc: RuntimeProc; sessionId: string }>();
  /** The keys "Allow for this session" allowed (copilotRuntime.sessionApproval), until the mode changes. */
  private readonly sessionAllowed = new Set<string>();

  constructor(private readonly opts: CopilotChatOptions) {
    this.sessionId = opts.sessionId || undefined;
    this.mode = opts.mode;
    this.model = opts.model || undefined;
    this.effort = isCopilotEffort(opts.effort) ? opts.effort : undefined;
    this.refused = new Set((opts.refusedModels ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean));
    this.explicitRefused = !!opts.autoOnlyState?.explicitRefused;
    this.autoWorked = !!opts.autoOnlyState?.autoWorked;
    this.clock = opts.clock ?? realClock;
  }

  /**
   * The account may allow only Auto (SA-371): a model other than Auto was refused, an Auto turn has gone through since,
   * no other model has, and Auto is not known refused. The model picker says so, and keeps its whole list.
   */
  get autoOnly(): boolean {
    return autoOnlyHolds(this.autoOnlyState, this.refused);
  }

  /** The two facts autoOnly is read from (SA-371), as a tab keeps them for its next chat. */
  get autoOnlyState(): AutoOnlyState {
    return { explicitRefused: this.explicitRefused, autoWorked: this.autoWorked };
  }

  /** Runs `change` on the autoOnly state, and tells the tab when either fact or autoOnly changed. */
  private updateAutoOnly(change: () => void): void {
    const was = [this.explicitRefused, this.autoWorked, this.autoOnly];
    change();
    const now = [this.explicitRefused, this.autoWorked, this.autoOnly];
    if (now.some((v, i) => v !== was[i])) {
      this.opts.onAutoOnly?.(this.autoOnlyState, this.autoOnly);
    }
  }

  /**
   * Takes the state from the session log again (SA-371): the log changed after this chat last said its own, so a turn
   * that ran elsewhere (a terminal resume, say) counts too. Tells the tab nothing, since the tab read it from the log.
   */
  syncAutoOnly(state: AutoOnlyState | undefined): void {
    this.explicitRefused = !!state?.explicitRefused;
    this.autoWorked = !!state?.autoWorked;
  }

  get status(): ChatStatus {
    return {
      running: !!this.child || !!this.proc,
      // Starting the runtime counts: Stop then takes the message back.
      busy: this.busy || this.connecting,
      queued: this.queue.length,
      mode: this.mode,
      model: this.model,
      modelId: this.live.reportedModel,
      finishing: (this.disposed && this.busy && (!!this.child || !!this.proc)) || undefined,
      lastTurn: this.lastTurn,
      awaiting: this.live.pendingPermissions().length || undefined,
      ...(this.busy && this.ownTurn ? { ownTurn: true } : {}),
      ...(this.background.length ? { background: this.background } : {}),
    };
  }

  get replying(): boolean {
    return this.busy && (!!this.child || !!this.proc);
  }

  get pid(): number | undefined {
    return this.child?.pid ?? this.proc?.rt.child.pid;
  }

  /**
   * While a turn runs or waits, and while the runtime process is up (it holds the session between turns, as a Claude
   * Code chat's process does). With a process per message, between turns no process has the session open.
   */
  get active(): boolean {
    return !!this.child || this.busy || this.queue.length > 0 || !!this.proc;
  }

  /** The runtime is starting: spawned, its handshake not answered yet. */
  private get connecting(): boolean {
    return !!this.proc && !this.proc.ready;
  }

  /** Turns go to the runtime (SA-395), unless this chat fell back to a process per message. */
  private get useRuntime(): boolean {
    return !!this.opts.runtime && !this.perMessage;
  }

  send(text: string): void {
    if (this.disposed || !text.trim()) {
      return;
    }
    this.live.addUser(text, this.busy || this.queue.length > 0);
    // What was said goes with it, and would be true again if this message doesn't put the session back.
    this.stillAssistedNoted = false;
    this.queue.push(text);
    this.opts.onChange();
    this.pump();
  }

  /** The card that can be answered, the oldest waiting, when it is the one named. */
  private openCard(requestId: string): PermissionPiece | undefined {
    const card = this.live.pendingPermissions()[0];
    return card?.requestId === requestId ? card : undefined;
  }

  /**
   * The user's answer to a card (SA-390). Allow lets the call run once. With `scope` `session` (or `true`) it also
   * covers later requests like it (sessionApproval) until the mode changes or the chat ends, and the cards already
   * waiting that it covers. Deny rejects it with a fixed feedback, so the model hears of it and carries on. On a question
   * card it is Skip: the form is cancelled. False when the card is not the one waiting, or is a question's to allow.
   */
  answer(requestId: string, allow: boolean, scope: AllowScope | boolean = 'once'): boolean {
    const card = this.openCard(requestId);
    if (!card) {
      return false;
    }
    if (card.questions) {
      if (allow) {
        return false;
      }
      this.settleQuestions(card, { action: 'cancel' });
      this.opts.onChange();
      return true;
    }
    const session = card.copilot?.session;
    if (!allow) {
      this.replyCard(card, { kind: 'reject', feedback: COPILOT_DENY_FEEDBACK }, {}, 'person');
    } else if (session && (scope === 'session' || scope === true)) {
      session.keys.forEach((k) => this.sessionAllowed.add(k));
      this.replyCard(card, { kind: 'approve-once', approvedInteractively: true }, { forSession: true });
      for (const other of this.live.pendingPermissions()) {
        if (other.copilot?.session?.keys.every((k) => this.sessionAllowed.has(k))) {
          this.replyCard(other, { kind: 'approve-once' }, { forSession: true });
        }
      }
    } else {
      this.replyCard(card, { kind: 'approve-once', approvedInteractively: true });
    }
    this.opts.onChange();
    return true;
  }

  /**
   * Deny with note on a card (SA-390): the note is the rejection's feedback, which the model gets. One that is empty
   * once trimmed denies as Deny does. False when the card is not the one waiting, or is a question card (Skip answers those).
   */
  denyWithNote(requestId: string, note: unknown): boolean {
    const card = this.openCard(requestId);
    if (!card || card.questions) {
      return false;
    }
    const text = typeof note === 'string' ? note.trim().slice(0, MAX_DENY_NOTE_CHARS) : '';
    this.replyCard(card, { kind: 'reject', feedback: text || COPILOT_DENY_FEEDBACK }, text ? { note: text } : {}, 'person');
    this.opts.onChange();
    return true;
  }

  /**
   * The user's answers on a question card, as the page sent them (formReply). False when the card is not the one waiting,
   * is no question card, or they do not answer or skip every question.
   */
  answerQuestions(requestId: string, picks: unknown): boolean {
    const card = this.openCard(requestId);
    const reply = card?.questions && formReply(card.input, picks);
    if (!card || !reply) {
      return false;
    }
    this.settleQuestions(card, { action: 'accept', content: reply.content }, { answers: reply.answers, skipped: reply.skipped });
    this.opts.onChange();
    return true;
  }

  /**
   * Settles a question card, and answers its form with `result`; with none, whatever ends the form does so itself. A
   * runtime that has gone since it asked is told nothing.
   */
  private settleQuestions(card: PermissionPiece, result: FormResult | undefined, extra: Partial<PermissionPiece> = {}): void {
    const from = this.questions.get(card.requestId);
    this.questions.delete(card.requestId);
    Object.assign(card, extra);
    card.state = result?.action === 'accept' ? 'allowed' : 'denied';
    if (from && result && this.proc === from.proc) {
      this.sendFormResult(from.proc, from.sessionId, card.requestId, result);
    }
  }

  /** Only a filled in form is an answer of the user's: the chat never sends one by itself. */
  private sendFormResult(proc: RuntimeProc, sessionId: string, requestId: string, result: FormResult): void {
    this.opts.log(`Question: ${result.action}`);
    const by = result.action === 'accept' ? { decisionContext: DECISION_CONTEXT.person } : {};
    proc.rt.request('session.ui.handlePendingElicitation', { sessionId, requestId, result, ...by }).then(
      (reply) => {
        if (obj(reply)?.success !== true) {
          this.opts.log('Question: it was over before the answer came.');
        }
      },
      (err: Error) => this.opts.log(`Question: ${err.message}`),
    );
  }

  /**
   * Answers a card's request and settles the card. A runtime that has gone since it asked is told nothing. `by` is only
   * given for the user's own Deny on this card: an Allow goes without it (AnsweredBy).
   */
  private replyCard(card: PermissionPiece, answer: PermissionAnswer, extra: Partial<PermissionPiece> = {}, by?: 'person'): void {
    const asked = this.asked.get(card.requestId);
    this.asked.delete(card.requestId);
    this.live.settleCard(card, answer.kind === 'approve-once', extra);
    if (asked && this.proc === asked.proc) {
      this.sendAnswer(asked.proc, asked.sessionId, card.requestId, asked.ask, answer, by);
    }
  }

  private sendAnswer(proc: RuntimeProc, sessionId: string, requestId: string, ask: PermissionAsk, answer: PermissionAnswer, by?: AnsweredBy): void {
    this.opts.log(`Permission ${String(ask.kind)} (${this.mode}): ${answer.kind}${by === 'judge' ? ", by Copilot CLI's check" : ''}`);
    const context = by ? { decisionContext: DECISION_CONTEXT[by] } : {};
    proc.rt
      .request('session.permissions.handlePendingPermissionRequest', { sessionId, requestId, result: wireAnswer(ask.kind, answer), ...context })
      .catch((err: Error) => this.opts.log(`Permission answer: ${err.message}`));
  }

  /**
   * Answers every card still waiting with `answer`, noting `why` on each: the turn stopped, or nobody is left to answer.
   * `subagents` false leaves those of background subagents, which go on without the turn. A question is told that nobody is
   * there (`decline`), and nothing during Stop: the abort closes it, and an answer before that could let the model go on.
   */
  private answerWaiting(answer: PermissionAnswer, why: string, subagents = true): void {
    for (const card of this.live.pendingPermissions()) {
      if (card.questions) {
        this.settleQuestions(card, this.stopping ? undefined : { action: 'decline' }, { why });
      } else if (subagents || !card.copilot?.subagent) {
        this.replyCard(card, answer, { why });
      }
    }
  }

  /**
   * Stop: the running turn's process is killed; messages still waiting go back to the message box, and so does the
   * running turn's own message once its process has exited (or can no longer take it), if copilot never took it. With no
   * turn running it stops nothing: a background subagent's question stays open.
   */
  interrupt(): void {
    const dropped = this.queue.splice(0);
    if (dropped.length) {
      this.live.dropQueued();
      this.opts.onUnsent(dropped);
    }
    const running = this.busy || this.connecting;
    this.stopTurn();
    if (running) {
      this.answerWaiting({ kind: 'reject' }, 'You stopped the turn');
    }
    this.opts.onChange();
  }

  /**
   * Ends the running turn: a process per message is killed; the runtime is asked to abort it (and killed if that does
   * not end it). A runtime still starting is killed, since nothing was sent yet (its messages were in the queue).
   */
  private stopTurn(): void {
    if (this.connecting) {
      const proc = this.proc!;
      this.proc = undefined;
      this.opts.log('Stopping: the runtime was still starting; killing it.');
      this.killRuntime(proc);
      this.noteStillAssisted();
    } else if (this.proc && this.busy) {
      this.abortRuntimeTurn();
    } else {
      this.kill();
    }
  }

  /** One waiting message out of the queue (SA-117); the running turn, and the other messages, carry on as they were. */
  takeQueued(id: number): ChatMessage | undefined {
    const at = this.live.takeQueued(id, this.queue.length, this.opts.log);
    if (at < 0) {
      return undefined;
    }
    const [text] = this.queue.splice(at, 1);
    this.opts.onChange();
    return { text };
  }

  /**
   * With a process per message, applies from the next message: each turn is a new process with its own allowances.
   * There Ask me and Assisted cannot work, so picking one goes to read only and says so. With the runtime, applies at once:
   * the chat answers each permission request by the mode it is in then, and what "Allow for this session" allowed ends, as
   * on a Claude Code card. The cards still waiting are answered too, but not by Ask me or Assisted: Copilot CLI has its
   * judge look at a request only as it comes. A question is no permission: its card waits on.
   */
  setMode(mode: string): void {
    if (!isCopilotMode(mode)) {
      return;
    }
    if (asksOnCard(mode) && this.perMessage) {
      this.mode = 'read';
      const text = noAskingPicked(mode);
      if (!this.live.pieces.some((p) => p.kind === 'notice' && p.text === text)) {
        this.live.notice(text, 'info');
      }
      this.opts.onChange();
      return;
    }
    if (mode === this.mode) {
      return;
    }
    this.mode = mode;
    this.sessionAllowed.clear();
    if (this.useRuntime) {
      this.live.mode = mode;
      for (const card of asksOnCard(mode) ? [] : this.live.pendingPermissions()) {
        const asked = this.asked.get(card.requestId);
        const answer = asked && permissionAnswer(mode, asked.ask, (p) => isInFolder(asked.proc.cwd, p));
        if (answer && answer !== 'ask' && card.copilot) {
          this.replyCard(card, answer, { copilot: { ...card.copilot, byMode: mode } });
        }
      }
      // A turn being set up does this itself, just before its message goes.
      if (!this.busy || this.rtSent) {
        void this.syncAssisted();
      }
      this.noteStillAssisted();
    }
    this.opts.onChange();
  }

  /**
   * Applies from the next message, as setMode does: each turn is a new process with its own `--model`. None (Default)
   * passes no --model, which a Copilot CLI turn can go back to at any time.
   */
  setModel(model: string | undefined): void {
    const next = model || undefined;
    if (next !== this.model) {
      this.model = next;
      this.opts.onChange();
    }
  }

  /**
   * Applies from the next message, as setModel does (SA-338): each turn is a new process with its own
   * `--reasoning-effort`. None (Default) passes none. A level isCopilotEffort refuses is ignored.
   */
  setEffort(effort: string | undefined): void {
    const next = effort || undefined;
    if ((next === undefined || isCopilotEffort(next)) && next !== this.effort) {
      this.effort = next;
      this.opts.onChange();
    }
  }

  /**
   * Ends the chat: no more turns start, waiting messages go back to the box, and a running turn finishes. The runtime
   * is then shut down (at once when no turn runs), and with it everything it has running in the background, which is not
   * waited for. Resolves once every process of the chat has exited.
   */
  end(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      const unsent = this.queue.splice(0);
      this.live.dropQueued();
      if (unsent.length) {
        this.opts.onUnsent(unsent);
      }
      // Nobody is left to answer a card, and the turn is held on it until it is answered (SA-390).
      this.answerWaiting({ kind: 'reject', feedback: ENDED_DENY_MESSAGE }, 'The chat was ended before it was answered.');
      if (this.connecting) {
        this.stopTurn();
      } else if (this.proc && !this.busy) {
        this.closeRuntime(this.proc);
      } else {
        // A turn that still runs needs no more reviews: nobody is left for the judge to spare a question.
        void this.syncAssisted();
      }
      this.noteStillAssisted();
      this.opts.onChange();
    }
    return this.finished();
  }

  /** Resolves once the running turn's process and the runtime (and any runtime being shut down) have exited. */
  private finished(): Promise<void> {
    return Promise.all([this.exited, this.proc?.exit, ...this.exiting]).then(() => undefined);
  }

  /** Runtimes asked to go (closed, killed, fallen back from) whose exit end() still waits for. */
  private readonly exiting = new Set<Promise<void>>();

  private waitFor(proc: RuntimeProc): void {
    if (!proc.exited && !this.exiting.has(proc.exit)) {
      this.exiting.add(proc.exit);
      void proc.exit.then(() => this.exiting.delete(proc.exit));
    }
  }

  /** Ends the chat and stops a running turn. */
  stopNow(): Promise<void> {
    const done = this.end();
    this.stopTurn();
    return done;
  }

  /**
   * The window is closing: ends the chat, and stops a turn still running after `turnGraceMs`. A runtime still there
   * CLOSING_KILL_MS from now is killed: each step has a limit of its own, but together they can take longer than VS Code gives.
   */
  dispose(turnGraceMs = TURN_GRACE_MS): Promise<void> {
    this.windowCloses = true;
    const proc = this.proc;
    const done = this.end();
    if (proc && !proc.exited) {
      const timer = this.clock.setTimeout(() => {
        if (!proc.exited && !proc.killed) {
          this.opts.log('The window is closing and the runtime is still there; killing it.');
          this.killRuntime(proc);
        }
      }, CLOSING_KILL_MS);
      void done.then(() => this.clock.clearTimeout(timer));
    }
    if (this.child || (this.proc && this.busy)) {
      if (turnGraceMs <= 0) {
        this.stopTurn();
      } else {
        const timer = this.clock.setTimeout(() => this.stopTurn(), turnGraceMs);
        void done.then(() => this.clock.clearTimeout(timer));
      }
    }
    return done;
  }

  private kill(): void {
    const child = this.child;
    // A process that has exited, its last output still draining, has nothing left to kill: its turn ends as it is.
    if (!child || this.stopping || this.exitHeard.has(child)) {
      return;
    }
    this.stopping = true;
    this.opts.log('Stopping the turn: killing its process.');
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    // A kill whose exit is never reported must not hold up whoever waits for it (window close above all). The turn
    // ends here, but its message, if copilot had not taken it, only goes back once the process can no longer take it.
    this.clock.setTimeout(() => {
      // An exit already heard ends the turn itself once its output has drained.
      if (this.child === child && !this.exitHeard.has(child)) {
        this.opts.log('No exit reported after the kill; no longer waiting for it.');
        this.onExit(child, null, 'SIGTERM', false);
      }
    }, KILL_WAIT_MS);
  }

  /**
   * Output from a stopped turn's process the chat no longer waits on: only a user.message matters, and only to it. A
   * new session's first turn that takes its message this late still started the session (SA-336): the chat binds to
   * it, as it would have on time, unless a later turn has started since (that one started a session of its own).
   */
  private onStaleStdout(child: ChatChild, chunk: string): void {
    const pending = this.handBacks.get(child);
    if (!pending) {
      return;
    }
    pending.stdout += chunk;
    const lines = pending.stdout.split('\n');
    pending.stdout = lines.pop() ?? '';
    for (const line of lines) {
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      pending.newId ??= namedSessionId(ev);
      if (!pending.taken && isUserMessageRecord(ev)) {
        pending.taken = true;
        this.opts.log('A stopped turn took its message after all; it stays sent.');
        this.clock.clearTimeout(pending.timer);
      }
    }
    if (!pending.taken) {
      return;
    }
    const late = this.sessionId === undefined && this.turns === pending.turn;
    if (late && pending.newId !== undefined) {
      this.handBacks.delete(child);
      this.bindStale(pending.newId);
    } else if (!late) {
      this.handBacks.delete(child);
    }
    // Otherwise it took the message and has not named its session yet: the rest of its output may (the result line).
  }

  /** Binds the session a stopped first turn started and gave its message to, late (SA-336), as bindNew would have. */
  private bindStale(id: string): void {
    const unsafe = unsafeCopilotSessionId(id);
    if (unsafe) {
      this.opts.log(`The new session's id is not taken: ${unsafe}`);
      return;
    }
    this.sessionId = id;
    this.opts.log(`New session (from a stopped turn): ${id}`);
    this.opts.onSessionId?.(id);
    this.opts.onChange();
  }

  /** A stopped turn's process has exited, or has had as long as it can take: its untaken message goes back. */
  private handBack(child: ChatChild, exited = false): void {
    // A process that is done has finished its last line, even one printed with no line end.
    if (exited && this.handBacks.get(child)?.stdout.trim()) {
      this.onStaleStdout(child, '\n');
    }
    const pending = this.handBacks.get(child);
    if (!pending) {
      return;
    }
    this.clock.clearTimeout(pending.timer);
    this.handBacks.delete(child);
    if (pending.taken || isUserMessage(pending.stdout)) {
      return;
    }
    this.opts.log('A stopped turn never took its message; it goes back to the box.');
    this.opts.onUnsent([pending.text]);
    this.opts.onChange();
  }

  private pump(): void {
    if (this.busy || this.connecting || !this.queue.length || this.disposed) {
      return;
    }
    const unsafe = (this.sessionId !== undefined ? unsafeCopilotSessionId(this.sessionId) : undefined) ?? (this.model !== undefined && !isCopilotModel(this.model) ? unsafeCopilotModel(this.model) : undefined);
    if (unsafe) {
      this.failStart(unsafe, false);
    } else if (!this.useRuntime) {
      this.pumpProcess();
    } else if (!this.proc) {
      this.startRuntime();
    } else {
      this.pumpRuntime(this.proc);
    }
  }

  /** The next message becomes the running turn. */
  private beginTurn(text: string): void {
    this.busy = true;
    this.ownTurn = false;
    this.inFlight = text;
    this.turns++;
    this.taken = false;
    this.stdout = '';
    this.tail = [];
    this.started = Date.now();
    this.turnModel = this.model;
    // Auto takes no level, so a turn on Auto passes none (copilotChatArgs leaves it out too).
    this.turnEffort = this.model && isAutoModel(this.model) ? undefined : this.effort;
    this.turnErrors = [];
    this.turnSessionModel = undefined;
    this.newId = undefined;
    this.newIdRefused = false;
    this.opts.onTurnStart?.();
    this.live.mode = this.mode;
    this.live.asks = this.useRuntime;
    this.live.markSent();
  }

  /** startWith for a process starting now; no arguments when there is none, or when asking for it failed (logged). */
  private lead(shell: boolean): CopilotStart {
    try {
      return this.opts.startWith?.(shell) ?? { args: [] };
    } catch (err) {
      this.opts.log(`startWith: ${err instanceof Error ? err.message : String(err)}`);
      return { args: [] };
    }
  }

  /** Passes an MCP server's status record to onMcpStatus; a failing hook is logged, never the turn's end. */
  private noteMcpStatus(ev: unknown): void {
    if (obj(ev)?.type !== 'session.mcp_server_status_changed') {
      return;
    }
    try {
      this.opts.onMcpStatus?.(ev);
    } catch (err) {
      this.opts.log(`session.mcp_server_status_changed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** A process per message: the next message runs as `copilot … --output-format json` with the message on stdin. */
  private pumpProcess(): void {
    const where = this.opts.launch();
    if ('error' in where) {
      this.failStart(where.error, false);
      return;
    }
    const text = this.queue.shift()!;
    this.beginTurn(text);
    const lead = this.lead(!!where.shell);
    const args = [...(where.args ?? []), ...lead.args, ...copilotChatArgs(this.sessionId, this.mode, this.turnModel, this.turnEffort)];
    this.opts.log(`Starting: ${where.exe} ${args.join(' ')}${where.cwd ? ` (in ${where.cwd})` : ''}${where.shell ? ' through cmd.exe' : ''}`);
    let child: ChatChild;
    try {
      child = this.opts.spawn(where.exe, args, where.cwd, !!where.shell, lead.env);
    } catch (err) {
      this.failStart((err as Error).message);
      return;
    }
    this.child = child;
    this.exited = new Promise<void>((resolve) => (this.onExited = resolve));
    child.stdin?.on('error', (err) => this.opts.log(`stdin: ${err.message}`));
    // A stopped process can still print after the chat stopped waiting for it, even once the next turn runs: its
    // output and exit belong to it, never to whichever turn is current.
    onText(child.stdout, (text) => (this.child === child ? this.onStdout(text) : this.onStaleStdout(child, text)));
    onText(child.stderr, (s) => {
      this.opts.log(`stderr: ${s.trimEnd()}`);
      if (this.child === child) {
        this.keepTail(s);
      }
    });
    child.on('error', (err) => {
      // ENOENT and the like arrive here, after spawn() returned.
      if (this.child === child) {
        this.child = undefined;
        this.settle();
        this.failStart(err.message);
      }
    });
    // Node can report the exit before the last of stdout has been read (a failed turn's error text, or the user.message
    // of a stopped one), so the process is only done at 'close', or STDIO_DRAIN_MS after its exit if a pipe stays open.
    let done = false;
    let drain: unknown;
    const finished = (code: number | null, signal: string | null) => {
      if (done) {
        return;
      }
      done = true;
      this.clock.clearTimeout(drain);
      if (this.child === child) {
        this.onExit(child, code, signal);
      } else {
        this.handBack(child, true);
      }
    };
    child.on('exit', (code, signal) => {
      if (!done && !this.exitHeard.has(child)) {
        this.exitHeard.add(child);
        drain = this.clock.setTimeout(() => finished(code, signal), STDIO_DRAIN_MS);
      }
    });
    child.on('close', finished);
    try {
      child.stdin?.write(text);
      child.stdin?.end();
    } catch (err) {
      this.opts.log(`stdin: ${(err as Error).message}`);
    }
    this.opts.onChange();
  }

  /**
   * A failed turn whose error says Copilot CLI refused a model (refusesModel): the `--model=X` it passed, or with none,
   * the model the session is set to. Copilot CLI keeps a refused `--model` as the session's model, so a turn with no
   * --model after it is refused the same way (1.0.122, SA-357). The chat therefore goes back to a model it passes: that
   * of its last turn that went through (unless that is the model refused now), else the one the session was set to
   * before this turn (its session.resume's selectedModel), unless another model was picked meanwhile. Default only when
   * neither is known. Neither is gone back to when it is known to be refused (this.refused): with Auto refused after X
   * was, the resume says X, and X would be refused again (SA-368). The tab is told, and the chat says what happened.
   */
  private noteRefusedModel(): void {
    const passed = this.turnModel;
    const refused = passed ?? this.turnSessionModel;
    if (!refused || ![...this.turnErrors, ...this.tail].some((t) => refusesModel(t, refused))) {
      return;
    }
    const known = (m: string | undefined): boolean => !!m && this.refused.has(m.toLowerCase());
    this.updateAutoOnly(() => {
      this.refused.add(refused.toLowerCase());
      // SA-371: a model other than Auto refused. The hint waits for an Auto turn to go through after it.
      if (!isAutoModel(refused)) {
        this.explicitRefused = true;
        this.autoWorked = false;
      }
    });
    const earlier = this.turnSessionModel && this.turnSessionModel !== refused && isCopilotModel(this.turnSessionModel) ? this.turnSessionModel : undefined;
    // The model the session was on, when it was refused earlier too: no model to go back to.
    const skipped = known(earlier) ? earlier : undefined;
    const before = skipped ? undefined : earlier;
    // A model that went through earlier and is refused now (withdrawn from the account, say) is no model to go back to.
    if (known(this.okModel?.model)) {
      this.okModel = undefined;
    }
    if (this.model === passed) {
      this.model = this.okModel?.model ?? before;
    }
    const now = this.model;
    this.opts.log(`Copilot CLI refused the model ${refused}${passed ? '' : ' (the session\'s own)'}; the chat is on ${now ?? 'Default'} now.`);
    const back = this.taken ? '' : ' Your message is back in the box.';
    const what = passed ? `the model ${refused}` : `the model ${refused}, which this session is set to,`;
    const then = now
      ? `, so the model picker is on ${now} again.`
      : skipped
        ? `, and it refused ${skipped} earlier too, so the model picker is on Default. Pick another model for the next message.`
        : passed
          ? ', so the model picker is on Default again. If Copilot CLI refuses the next message too, pick another model.'
          : '. Pick another model (Auto, say) for the next message.';
    this.live.notice(
      `Copilot CLI refused ${what} on this account${then}${back} ` +
        `The list offers every model this Copilot CLI version knows, and your account may not have them all.`,
      'error',
    );
    this.opts.onModelRefused?.(refused, now);
  }

  /**
   * A failed turn whose error says the model takes no reasoning effort, or not that level (refusesEffort, SA-338): Auto
   * refuses every level, and a turn with no --model runs on Auto when that is the user's own Copilot CLI setting. The
   * chat goes back to Default effort (unless another level was picked meanwhile), the tab is told, and the chat says so.
   * Copilot CLI refuses the level before the session takes the message, so the message is back in the box already.
   */
  private noteRefusedEffort(): void {
    const level = this.turnEffort;
    if (!level || ![...this.turnErrors, ...this.tail].some(refusesEffort)) {
      return;
    }
    if (this.effort === level) {
      this.effort = undefined;
    }
    const model = this.turnModel;
    this.opts.log(`Copilot CLI refused the reasoning effort ${level} for ${model ?? 'its default model'}; the chat is on ${this.effort ?? 'Default'} effort now.`);
    const back = this.taken ? '' : ' Your message is back in the box.';
    this.live.notice(
      `Copilot CLI refused the reasoning effort ${level} for ${model ? `the model ${model}` : 'the model it runs on by default (Auto, say)'}, ` +
        `so the effort picker is on ${this.effort ?? 'Default'} again.${back} Auto takes no effort level, and other models take only some of them.`,
      'error',
    );
    this.opts.onEffortRefused?.(level, model);
  }

  /**
   * A runtime turn with a level and no model, on a session that runs on Auto (SA-395). Auto takes no level, and where a
   * process per message has it refused, the runtime takes Auto and drops the level without a word. So the turn runs
   * with none, the chat goes back to Default effort (unless another level was picked meanwhile), and the tab says so,
   * as noteRefusedEffort does; the message itself runs.
   */
  private dropEffortOnAuto(level: string): void {
    this.turnEffort = undefined;
    if (this.effort === level) {
      this.effort = undefined;
    }
    this.opts.log(`This session runs on Auto, which takes no reasoning effort: ${level} not sent; the chat is on ${this.effort ?? 'Default'} effort now.`);
    this.live.notice(
      `This session runs on Auto, which takes no reasoning effort level, so the message runs without ${level} and the effort picker is on ${this.effort ?? 'Default'} again. ` +
        `Pick a model in the model picker to set a level.`,
      'info',
    );
    this.opts.onEffortRefused?.(level, 'auto');
    this.opts.onChange();
  }

  private keepTail(text: string): void {
    this.tail = [...this.tail, ...text.split(/\r?\n/).filter((l) => l.trim())].slice(-5);
  }

  /** The process could not start: nothing was sent, so every message goes back to the message box. */
  private failStart(message: string, prefix = true): void {
    const text = prefix ? `Could not start GitHub Copilot CLI: ${message}` : message;
    this.opts.log(text);
    const unsent = [...(this.inFlight !== undefined && !this.taken ? [this.inFlight] : []), ...this.queue];
    this.busy = false;
    // A Stop just before the error (its kill can be what fails) must not leave the next turn's Stop doing nothing.
    this.stopping = false;
    this.inFlight = undefined;
    this.queue = [];
    this.live.dropUnsent();
    this.live.notice(text, 'error');
    this.noteStillAssisted();
    if (unsent.length) {
      this.opts.onUnsent(unsent);
    }
    this.opts.onChange();
  }

  private onStdout(chunk: string): void {
    this.lastActivity = Date.now();
    this.stdout += chunk;
    let nl: number;
    let changed = false;
    while ((nl = this.stdout.indexOf('\n')) >= 0) {
      const line = this.stdout.slice(0, nl).trim();
      this.stdout = this.stdout.slice(nl + 1);
      if (!line) {
        continue;
      }
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        // Copilot CLI prints its errors as plain text; one such line must not stop the chat.
        this.opts.log(`stdout: ${line.slice(0, 300)}`);
        this.keepTail(line);
        continue;
      }
      changed = this.handleRecord(ev) || changed;
    }
    if (changed) {
      this.opts.onChange();
    }
  }

  /** One record of the running turn, from a process's stdout or the runtime's `session.event`; true when pieces changed. */
  private handleRecord(ev: unknown): boolean {
    if (isUserMessageRecord(ev)) {
      this.taken = true;
      this.rtRecordId = str(obj(ev)?.id);
    }
    const error = obj(ev)?.type === 'session.error' && !str(obj(ev)?.agentId) ? str(obj(obj(ev)?.data)?.message) : undefined;
    if (error) {
      this.turnErrors.push(error);
    }
    if (obj(ev)?.type === 'session.resume') {
      this.turnSessionModel = str(obj(obj(ev)?.data)?.selectedModel)?.trim() || undefined;
    }
    this.noteMcpStatus(ev);
    if (obj(ev)?.type === 'session.skills_loaded') {
      try {
        this.opts.onSkillsLoaded?.(obj(ev)?.data);
      } catch (err) {
        // The menu's list is not worth the turn.
        this.opts.log(`session.skills_loaded: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (this.sessionId === undefined && this.newId === undefined) {
      // A new session's turn (SA-336): `session.start` names it first; the `result` line at the end names it too.
      this.newId = namedSessionId(ev);
    }
    const changed = this.live.applyCopilot(ev);
    this.bindNew();
    return changed;
  }

  /**
   * A new session's chat takes the session its first turn started (SA-336), once the turn has named it and the session
   * has taken the message: every later turn resumes it. A turn refused before that (a refused model, not signed in, Stop
   * before the message was taken) binds nothing, and the next message starts afresh: resuming that empty session would
   * keep a refused `--model` as its model and be refused again (SA-357). An id that could not go on a command line is
   * never taken.
   */
  private bindNew(): void {
    const id = this.newId;
    if (this.sessionId !== undefined || id === undefined || !this.taken || this.newIdRefused) {
      return;
    }
    const unsafe = unsafeCopilotSessionId(id);
    if (unsafe) {
      // Kept as the turn's id, so the `result` line does not name it again; the next turn starts afresh.
      this.newIdRefused = true;
      this.opts.log(`The new session's id is not taken: ${unsafe}`);
      this.live.notice(unsafe, 'error');
      return;
    }
    this.newId = undefined;
    this.sessionId = id;
    this.opts.log(`New session: ${id}`);
    this.opts.onSessionId?.(id);
  }

  private settle(): void {
    this.onExited?.();
    this.onExited = undefined;
    this.exited = undefined;
  }

  /** The turn's process exited, or (heard false) a kill's exit was given up on and the process may still be running. */
  private onExit(child: ChatChild, code: number | null, signal: string | null, heard = true): void {
    if (this.child !== child) {
      return;
    }
    // A process that is done gets its unfinished last line read as a line. One given up on may still be printing it, so
    // that start of a line is not read here: it is kept for the hand-back below, which reads the rest as it arrives.
    const unfinished = this.stdout;
    this.stdout = '';
    if (heard && unfinished.trim()) {
      this.onStdout(`${unfinished}\n`);
    }
    this.opts.log(`Exited: code ${code}${signal ? `, signal ${signal}` : ''}`);
    this.lastActivity = Date.now();
    this.child = undefined;
    const stopped = this.stopping;
    this.stopping = false;
    const failed = !stopped && code !== 0;
    if (failed) {
      const tail = this.tail.length ? ` ${this.tail.join(' ')}` : '';
      this.live.notice(`GitHub Copilot CLI ${code === null ? `stopped (${signal})` : `exited with code ${code}`}.${tail}`, 'error');
      // A process that failed before the session took the message (no such session, not signed in) did nothing with
      // it, and would do the same with the next: they all go back to the box.
      if (!this.taken) {
        const unsent = [...(this.inFlight !== undefined ? [this.inFlight] : []), ...this.queue.splice(0)];
        this.live.dropUnsent();
        if (unsent.length) {
          this.opts.onUnsent(unsent);
        }
      }
      this.noteRefusedModel();
      this.noteRefusedEffort();
    } else if (stopped && !this.taken && this.inFlight !== undefined) {
      // Stopped before the session took the message: it was never sent, so it goes back to the box. Messages sent
      // after Stop stay queued and run next, as they would after any stopped turn.
      this.live.dropInFlight();
      if (heard) {
        this.opts.onUnsent([this.inFlight]);
      } else {
        // Still possibly running: on macOS and Linux it may not even have had its SIGKILL yet. Back to the box only
        // once it can no longer take the message (the kill was KILL_WAIT_MS ago).
        const timer = this.clock.setTimeout(() => this.handBack(child), HAND_BACK_WAIT_MS - KILL_WAIT_MS);
        // A new session's turn keeps the id it already named, in case it takes the message yet (SA-336).
        const newId = this.sessionId === undefined && !this.newIdRefused ? this.newId : undefined;
        this.handBacks.set(child, { text: this.inFlight, stdout: unfinished, timer, turn: this.turns, newId });
      }
    } else if (stopped && !heard && this.taken && this.sessionId === undefined && this.newId === undefined && !this.newIdRefused) {
      // A new session's first turn that took its message in time but has not named its session yet (no session.start):
      // its result line, still to come, names it (SA-336). It waits for that line, or its exit, with nothing to hand back.
      this.handBacks.set(child, { text: this.inFlight ?? '', stdout: unfinished, timer: undefined, turn: this.turns, taken: true });
    }
    this.afterTurn(failed, stopped);
    this.settle();
    this.opts.onChange();
    this.pump();
  }

  /**
   * What every turn's end does, whichever way it ran: what went through, the pieces, the state line. A turn of Copilot
   * CLI's own passed no model or effort, so it says nothing of what was picked.
   */
  private afterTurn(failed: boolean, stopped: boolean): void {
    if (!failed && !stopped && !this.ownTurn) {
      this.okModel = { model: this.turnModel };
      // The account has that model after all (given back, say): it may be gone back to again.
      const ran = this.turnModel ?? this.turnSessionModel;
      if (ran) {
        this.updateAutoOnly(() => {
          this.refused.delete(ran.toLowerCase());
          // SA-371: Auto went through (the hint may show), or another model did (the account allows more than Auto).
          if (isAutoModel(ran)) {
            this.autoWorked = true;
          } else {
            this.explicitRefused = false;
          }
        });
      }
    }
    this.live.endTurn();
    this.lastTurn = { durationMs: Date.now() - this.started, error: failed || undefined, interrupted: stopped || undefined };
    this.busy = false;
    this.ownTurn = false;
    this.inFlight = undefined;
  }

  // ---------- the long-lived runtime (SA-395) ----------

  /**
   * Starts the runtime for the first message (or the first after it exited): spawned in the session's folder, then the
   * `connect` handshake. A tested protocol version makes it ready and the message is sent; any other version, a failed
   * handshake or an exit before it answers, and the chat runs a process per message from then on.
   */
  private startRuntime(): void {
    const where = this.opts.launch();
    if ('error' in where) {
      this.failStart(where.error, false);
      return;
    }
    const lead = this.lead(!!where.shell);
    const args = [...(where.args ?? []), ...lead.args, ...RUNTIME_ARGS];
    this.opts.log(`Starting the runtime: ${where.exe} ${args.join(' ')}${where.cwd ? ` (in ${where.cwd})` : ''}${where.shell ? ' through cmd.exe' : ''}`);
    let child: ChatChild;
    try {
      child = this.opts.spawn(where.exe, args, where.cwd, !!where.shell, lead.env);
    } catch (err) {
      this.failStart((err as Error).message);
      return;
    }
    let resolveExit!: () => void;
    const exit = new Promise<void>((r) => (resolveExit = r));
    const rt: CopilotRuntime = new CopilotRuntime(child, {
      onEvent: (sessionId, event) => {
        if (this.proc === proc) {
          this.onRuntimeEvent(sessionId, event);
        }
      },
      onRequest: (method, params) => (method === 'hostPolicy.preCheck' ? this.preCheck(proc, params) : undefined),
      log: this.opts.log,
    });
    const proc: RuntimeProc = {
      rt,
      cwd: where.cwd,
      exit,
      exited: false,
      gone: (why, code, signal) => {
        if (proc.exited) {
          return;
        }
        proc.exited = true;
        rt.closed(why);
        resolveExit();
        if (this.proc === proc) {
          this.onRuntimeExit(proc, why, code, signal);
        }
      },
    };
    this.proc = proc;
    child.stdin?.on('error', (err) => this.opts.log(`runtime stdin: ${err.message}`));
    // Bytes, not onText: Content-Length counts them, and FrameReader decodes each whole message.
    child.stdout?.on('data', (chunk) => {
      this.lastActivity = Date.now();
      rt.data(chunk);
    });
    onText(child.stderr, (s) => {
      this.opts.log(`runtime stderr: ${s.trimEnd()}`);
      if (this.proc === proc) {
        this.keepTail(s);
      }
    });
    child.on('error', (err) => {
      if (this.proc === proc && !proc.ready) {
        // ENOENT and the like: copilot cannot be started at all, which a process per message would not change.
        this.proc = undefined;
        proc.gone(err.message, null, null);
        this.failStart(err.message);
        return;
      }
      proc.gone(err.message, null, null);
    });
    child.on('exit', (code, signal) => proc.gone(`exited with code ${code}${signal ? `, signal ${signal}` : ''}`, code, signal));
    const timer = this.clock.setTimeout(() => {
      if (this.proc === proc && !proc.ready) {
        this.fallBack(`Copilot CLI's long-lived mode did not answer within ${RUNTIME_CONNECT_MS / 1000} s`);
      }
    }, RUNTIME_CONNECT_MS);
    this.opts.onChange();
    void rt.handshake().then(
      ({ protocolVersion, version }) => {
        this.clock.clearTimeout(timer);
        if (this.proc !== proc) {
          return;
        }
        if (!TESTED_PROTOCOL_VERSIONS.includes(protocolVersion)) {
          this.fallBack(`This Copilot CLI${version ? ` (${version})` : ''} speaks version ${protocolVersion} of its runtime protocol, which Chat here has not been tested with`);
          return;
        }
        proc.ready = true;
        this.opts.log(`Runtime ready: protocol ${protocolVersion}${version ? `, Copilot CLI ${version}` : ''}.`);
        if (this.disposed) {
          this.closeRuntime(proc);
        }
        this.opts.onChange();
        this.pump();
      },
      (err: Error) => {
        this.clock.clearTimeout(timer);
        if (this.proc === proc && !proc.ready) {
          this.fallBack(`Copilot CLI's long-lived mode did not start (${err.message})`);
        }
      },
    );
  }

  /** The runtime cannot be used: it goes, and this chat runs a process per message from now on, saying why once. */
  private fallBack(reason: string): void {
    const proc = this.proc;
    this.proc = undefined;
    this.rtSession = undefined;
    this.perMessage = true;
    if (proc && !proc.exited) {
      this.killRuntime(proc);
    }
    const tail = this.tail.length ? ` ${this.tail.join(' ')}` : '';
    this.tail = [];
    const asking = asksOnCard(this.mode) ? ` ${noAsking(this.mode)}` : '';
    if (asking) {
      this.mode = 'read';
    }
    const text = `${reason}, so each message runs in a Copilot CLI process of its own.${asking}`;
    this.opts.log(`${text}${tail}`);
    this.live.notice(text, 'info');
    this.noteStillAssisted();
    this.opts.onChange();
    this.pump();
  }

  /** The next message goes to the runtime as the running turn. */
  private pumpRuntime(proc: RuntimeProc): void {
    const text = this.queue.shift()!;
    this.beginTurn(text);
    this.newRuntimeTurn();
    this.opts.onChange();
    void this.runtimeTurn(proc, text);
  }

  /** What a runtime turn knows of its message and its end, as before anything was sent. */
  private newRuntimeTurn(): void {
    this.rtSent = false;
    this.rtAccepted = false;
    this.rtMessageId = undefined;
    this.rtRecordId = undefined;
    this.rtIdle = undefined;
    this.rtAborted = false;
    this.recall = undefined;
    this.withdrawal = undefined;
    for (const timer of [this.abortTimer, this.takenTimer, this.recallTimer]) {
      this.clock.clearTimeout(timer);
    }
    this.abortTimer = this.takenTimer = this.recallTimer = undefined;
  }

  /**
   * One turn on the runtime: the session opened (resumed, or for a new session's tab created) if this process has not
   * yet, Copilot CLI asking the chat about each tool call, the sandbox as the user's settings have it, the folder's trust,
   * the picked model and effort set if they changed, Assisted if that is picked, then `session.send`. The turn goes on until
   * `assistant.idle` (onMainIdle).
   */
  private async runtimeTurn(proc: RuntimeProc, text: string): Promise<void> {
    const turn = this.turns;
    const current = () => this.proc === proc && this.busy && this.turns === turn;
    try {
      const sessionId = await this.openRuntimeSession(proc);
      await this.followModeButton(proc, sessionId);
      if (current() && !this.stopping) {
        await this.followSandbox(proc, sessionId);
      }
      if (current() && !this.stopping) {
        await this.followFolderTrust(proc, sessionId);
      }
      if (current() && !this.stopping) {
        await this.setRuntimeModel(proc, sessionId);
      }
      if (current() && !this.stopping) {
        await this.syncAssisted();
      }
      if (!current()) {
        return;
      }
      if (this.stopping) {
        // Stopped before anything was sent: the message goes back to the box.
        this.finishRuntimeTurn(false, true);
        return;
      }
      this.rtSent = true;
      await proc.rt.request('session.send', { sessionId, prompt: text }, (sent) => {
        if (current()) {
          this.rtAccepted = true;
          this.rtMessageId = str(obj(sent)?.messageId);
          if (this.stopping) {
            this.stopSent(proc, sessionId);
          }
        }
      });
    } catch (err) {
      if (!current()) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.opts.log(`The turn failed: ${message}`);
      if (this.stopping) {
        this.finishRuntimeTurn(false, true);
        return;
      }
      this.keepTail(message);
      this.live.notice(err instanceof NotSent ? message : `GitHub Copilot CLI: ${message}`, 'error');
      this.finishRuntimeTurn(true, false);
    }
  }

  /**
   * The session the runtime works on. A tab's session is resumed with no model, as a turn with no --model resumes it,
   * and the model it is on (`modelState`) is the one the turn's own change replaces. A new session's tab creates one,
   * with the turn's model and effort, as a first turn with --model does (SA-336); it is bound once it takes the message.
   * Either way it is opened with only the user's own skills and agents (sessionSetup), in the sandbox when the user has it
   * on; nothing is opened when that can't be told. followModeButton comes next, then followSandbox and followFolderTrust.
   */
  private async openRuntimeSession(proc: RuntimeProc): Promise<string> {
    if (this.rtSession) {
      // Its reading of the settings counts only for the message that opened it.
      this.rtSession.wanted = undefined;
      this.turnSessionModel = this.rtSession.model;
      return this.rtSession.id;
    }
    const log = (line: string) => this.opts.log(`Folder trust: ${line}`);
    const settings = await this.settingsNow(proc);
    const wanted = await this.wantedSandbox(proc, settings);
    const { opening, trusted } = await sessionSetup(settings, proc.cwd, log, this.opts.env);
    // A session's sandbox is not in its log, so every open passes it. With it off, nothing is passed.
    const sandbox = wanted.config.enabled ? { sandbox: wanted.config, sandboxSource: 'user_enabled' } : {};
    const base = { workingDirectory: proc.cwd, permissions: { request: true, ...sandbox }, events: { streaming: true }, ...opening };
    const set = { trusted, skillFolders: opening.skills.directories, sandbox: wanted.config, wanted };
    if (this.sessionId !== undefined) {
      const id = this.sessionId;
      const reply = obj(await this.openAsking(proc, 'session.resume', () => ({ ...base, sessionId: id })));
      const state = obj(reply?.modelState);
      this.rtSession = { id, model: str(state?.modelId)?.trim() || undefined, effort: str(state?.reasoningEffort), ...set };
      this.turnSessionModel = this.rtSession.model;
      return id;
    }
    const model = this.turnModel;
    const effort = this.turnEffort;
    const reply = obj(
      await this.openAsking(proc, 'session.create', () => ({
        ...base,
        sessionId: randomUUID(),
        ...(model ? { model } : {}),
        ...(effort ? { inference: { reasoningEffort: effort } } : {}),
      })),
    );
    const id = str(reply?.sessionId)?.trim();
    if (!id) {
      throw new Error('session.create named no session');
    }
    // A session created with no model runs on the user's own default, which may be Auto: it took no level then.
    const onModel = model ?? (str(obj(reply?.modelState)?.modelId)?.trim() || undefined);
    const dropped = !!effort && !!onModel && isAutoModel(onModel);
    if (dropped) {
      this.dropEffortOnAuto(effort);
    }
    this.rtSession = { id, model: onModel, effort: dropped ? undefined : effort, ...set };
    this.newId ??= id;
    this.bindNew();
    return id;
  }

  /**
   * Opens the session with Copilot CLI's `ask_user` (ASKS_USER). A runtime that answers with an error is asked again
   * without it, whatever the error says: no version is known to refuse those options, so how one would say it isn't either.
   * Copilot then has no such tool and asks in plain text. An error that had another cause comes again.
   */
  private async openAsking(proc: RuntimeProc, method: 'session.create' | 'session.resume', params: () => Record<string, unknown>): Promise<unknown> {
    try {
      return await proc.rt.request(method, { ...params(), ...ASKS_USER });
    } catch (err) {
      if (proc.rt.isClosed || this.stopping) {
        throw err;
      }
      this.opts.log(`${method} with question cards: ${err instanceof Error ? err.message : String(err)}. Trying without them.`);
      return proc.rt.request(method, params());
    }
  }

  /**
   * Has Copilot CLI ask about each tool call, so that the permission button decides. A session keeps the permission mode
   * it was given in a terminal, and a resume brings it back. It is cleared for the session as it is open here, which
   * writes nothing to the log, so the terminal keeps it. Checked before every message, and before followFolderTrust,
   * which can start the repository's servers and hooks. The message is sent only once the runtime says `manual`, or
   * `assisted` while that is picked, whoever put the session in it: it asks the chat about each call too.
   */
  private async followModeButton(proc: RuntimeProc, sessionId: string): Promise<void> {
    // A pick just before the message may still be on its way.
    await this.syncing;
    const session = this.rtSession;
    const found = await this.modeNow(proc, sessionId);
    if (!session || this.rtSession !== session) {
      return;
    }
    // One this chat left in Assisted, in a runtime that has exited since, was not the session's own.
    this.wroteAssisted &&= found === ASSISTED_MODE || found === undefined;
    const ours = !!session.assisted || this.wroteAssisted;
    session.ownMode = ours || found === ASKING_MODE ? (session.ownMode ?? ASKING_MODE) : (found ?? 'unknown');
    if (found === ASKING_MODE) {
      session.assisted = false;
      return;
    }
    if (this.stopping) {
      return;
    }
    if (found === ASSISTED_MODE && this.mode === 'assisted') {
      if (!session.assisted) {
        session.assisted = true;
        await this.skipFolderReads(proc, sessionId);
      }
      return;
    }
    await this.leaveAssisted(proc, sessionId);
    const now = this.stopping ? undefined : await this.modeNow(proc, sessionId);
    if (this.stopping) {
      return;
    }
    this.opts.log(`Permission mode: ${found ?? 'unknown'} in the session, ${now ?? 'unknown'} once cleared.`);
    if (now !== ASKING_MODE) {
      throw new NotSent(NOT_SWITCHED);
    }
    session.assisted = false;
    this.noteTerminalMode(session.ownMode);
  }

  /**
   * Says once that the session has a mode of its own in the terminal, which it keeps. Not with Assisted picked: what the
   * terminal gets then is only known once it is on (enterAssisted).
   */
  private noteTerminalMode(own: string | undefined): void {
    if (this.mode !== 'assisted' && !this.modeNoted && own !== undefined && own !== ASKING_MODE) {
      this.modeNoted = true;
      this.live.notice(terminalModeNote(own === 'unknown' ? undefined : own), 'info');
      this.opts.onChange();
    }
  }

  /** A request about the session's permission mode; undefined, and logged, when it fails. */
  private async modeRequest(proc: RuntimeProc, sessionId: string, name: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown> | undefined> {
    try {
      return obj(await this.requestWithin(proc, `session.permissions.${name}`, { sessionId, ...params }, MODE_WAIT_MS));
    } catch (err) {
      this.opts.log(`Permission mode: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  private async modeNow(proc: RuntimeProc, sessionId: string): Promise<string | undefined> {
    return str((await this.modeRequest(proc, sessionId, 'getMode'))?.mode);
  }

  /**
   * Has the open session in Copilot CLI's Assisted mode while that is picked, and out of it otherwise, also once the chat
   * has ended. One change at a time, each by what is picked when its turn comes. Whatever the session is in, the chat
   * answers by its own mode (answerPermission), so nothing depends on how fast this goes.
   */
  private syncAssisted(): Promise<void> {
    const proc = this.proc;
    const session = this.rtSession;
    if (proc && session) {
      this.syncing = this.syncing.then(async () => {
        const wanted = () => this.mode === 'assisted' && !this.disposed;
        if (this.rtSession !== session || wanted() === !!session.assisted) {
          return;
        }
        if (!session.assisted) {
          await this.enterAssisted(proc, session);
        }
        if (session.assisted && !wanted()) {
          await this.leaveAssisted(proc, session.id);
          // One the terminal has in Assisted stays so there.
          if (!session.assisted && !this.disposed) {
            this.noteTerminalMode(session.ownMode);
          }
        }
      });
    }
    return this.syncing;
  }

  /**
   * `setMode` writes to the session's log, so the terminal gets the session in Assisted too, until leaveAssisted. Refused
   * by policy, or not in Assisted afterwards, the chat goes to Ask me.
   */
  private async enterAssisted(proc: RuntimeProc, session: NonNullable<CopilotChat['rtSession']>): Promise<void> {
    await this.skipFolderReads(proc, session.id);
    if (this.rtSession !== session) {
      return;
    }
    // Before the answer: a process that goes without one may have written it, and what is said then looks at this.
    const wrote = this.wroteAssisted;
    this.wroteAssisted ||= session.ownMode !== ASSISTED_MODE;
    const reply = await this.modeRequest(proc, session.id, 'setMode', { mode: ASSISTED_MODE });
    if (reply?.success !== false) {
      session.assisted = true;
    } else {
      this.wroteAssisted = wrote;
    }
    const now = reply?.success === true ? await this.modeNow(proc, session.id) : undefined;
    this.opts.log(`Permission mode: Assisted ${now === ASSISTED_MODE ? 'is on' : 'was not turned on'}.`);
    if (this.rtSession !== session) {
      return;
    }
    if (now !== ASSISTED_MODE) {
      this.noAssisted(ASSISTED_REFUSED);
      if (!session.assisted) {
        this.noteTerminalMode(session.ownMode);
      }
    } else if (this.wroteAssisted && session.ownMode !== ASKING_MODE && !this.modeLostNoted) {
      this.modeLostNoted = true;
      this.live.notice(terminalModeLost(session.ownMode === 'unknown' ? undefined : session.ownMode), 'info');
      this.opts.onChange();
    }
  }

  /**
   * Has the session ask about everything again. One this chat put in Assisted gets `manual` in its log too, so that the
   * terminal doesn't find it in Assisted. That has to be the first change: from `manual`, the runtime writes nothing. One
   * that was in Assisted or Allow All before is only cleared, which writes nothing.
   */
  private async leaveAssisted(proc: RuntimeProc, sessionId: string): Promise<void> {
    const session = this.rtSession;
    const reply = await (this.wroteAssisted ? this.modeRequest(proc, sessionId, 'setMode', { mode: ASKING_MODE }) : this.modeRequest(proc, sessionId, 'clearResumeEscalation'));
    if (reply?.success === true && session) {
      session.assisted = false;
      if (this.wroteAssisted) {
        this.wroteAssisted = false;
        session.ownMode = ASKING_MODE;
      }
    }
  }

  /**
   * This chat left the session in Assisted for the terminal: its process went before `manual` was back in the log. The tab
   * has not said so yet. No process is started only to put it back; the next message does (followModeButton). A new
   * session that never took a message has nothing to resume.
   */
  private get leftInAssisted(): boolean {
    return this.wroteAssisted && !this.proc && this.sessionId !== undefined && !this.stillAssistedNoted;
  }

  /** What to say of that, once until the next message, when another mode is picked or the chat has ended. */
  private stillAssisted(): string | undefined {
    if (!this.leftInAssisted || (this.mode === 'assisted' && !this.disposed)) {
      return undefined;
    }
    this.stillAssistedNoted = true;
    return leftAssistedText(!this.disposed && this.useRuntime ? 'Your next message here' : undefined);
  }

  /**
   * What to say of that as the session goes on in a terminal, where the tab's own notice covers the chat's. The chat is
   * not ended for it: only this chat knows that the session's Assisted is not the terminal's own (wroteAssisted), so that
   * a message sent after coming back takes it out.
   */
  stillAssistedInTerminal(): string | undefined {
    if (!this.leftInAssisted) {
      return undefined;
    }
    this.stillAssistedNoted = true;
    return leftAssistedText(this.useRuntime ? 'A message sent in the chat with another mode picked' : undefined);
  }

  private noteStillAssisted(): void {
    const text = this.stillAssisted();
    if (text && this.disposed) {
      this.opts.onLeft?.(text);
    } else if (text) {
      this.live.notice(text, 'info');
      this.opts.onChange();
    }
  }

  /** Has the judge not look at what the chat approves anyway (preCheck). A runtime without it goes on: it only saves reviews. */
  private async skipFolderReads(proc: RuntimeProc, sessionId: string): Promise<void> {
    await this.modeRequest(proc, sessionId, 'configure', { hostPolicyPreCheck: { enabled: true, policyRevision: PRE_CHECK_REVISION } });
  }

  /** Assisted can't be had, for the reason `why`: the chat asks the user instead, as if Ask me had been picked. */
  private noAssisted(why: string): void {
    if (this.mode === 'assisted') {
      this.live.notice(why, 'info');
      this.setMode('ask');
      this.opts.onNoAssisted?.();
    }
  }

  /** The runtime asks, before it has its judge look at a request, whether the chat approves it anyway (preCheckAnswer). */
  private preCheck(proc: RuntimeProc, params: unknown): unknown {
    const mine = this.proc === proc && !this.stopping && !proc.closing && !!this.rtSession && obj(params)?.sessionId === this.rtSession.id;
    return preCheckAnswer(params, (p) => mine && isInFolder(proc.cwd, p));
  }

  /** The user's Copilot CLI settings, read again (copilotTrust.userSettings). */
  private settingsNow(proc: RuntimeProc): Promise<unknown> {
    return userSettings(
      (method, params) => this.requestWithin(proc, method, params, SANDBOX_WAIT_MS),
      (line) => this.opts.log(line),
    );
  }

  /**
   * The sandbox the next message is to run in, by the user's `settings`; the message isn't sent when they don't tell.
   * Where commands in the sandbox can change the settings file (canChangeSettings), one that is on stays as it is for as
   * long as this chat lasts, so that no command can turn it off for the next message.
   */
  private async wantedSandbox(proc: RuntimeProc, settings: unknown): Promise<WantedSandbox> {
    const file = userSettingsFile(proc.cwd, this.opts.env);
    const setting = await readSandbox(settings, file);
    if ('unknown' in setting) {
      throw new NotSent(sandboxUnknownText(setting.file));
    }
    const { config } = setting;
    const had = this.sandbox;
    if (had && !sameSandbox(had, config) && (await canChangeSettings(proc.cwd, file, had))) {
      return { config: had, kept: config.enabled ? 'rules' : 'off' };
    }
    return { config };
  }

  /**
   * Has the open session run in the sandbox the user's settings turn on, or in none, before every message: they are read
   * again, and a change is passed on. When it should be on, the message is sent only once the runtime says it is. Before
   * followFolderTrust, which can start the repository's servers and hooks. An organization can have the sandbox on
   * whatever the user's settings say.
   */
  private async followSandbox(proc: RuntimeProc, sessionId: string): Promise<void> {
    const session = this.rtSession;
    if (!session) {
      return;
    }
    const { config, kept } = session.wanted ?? (await this.wantedSandbox(proc, await this.settingsNow(proc)));
    session.wanted = undefined;
    const gone = () => this.stopping || this.rtSession !== session;
    const request = async (method: string, params: unknown): Promise<Record<string, unknown> | undefined> => {
      try {
        return obj(await this.requestWithin(proc, method, params, SANDBOX_WAIT_MS));
      } catch (err) {
        this.opts.log(`Sandbox: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    };
    if (gone()) {
      return;
    }
    if (!session.sandbox || !sameSandbox(session.sandbox, config)) {
      session.sandbox = undefined;
      this.opts.log(`Sandbox: ${config.enabled ? 'on' : 'off'} in the user's settings; passing it on.`);
      const permissions = { sandbox: config, sandboxSource: config.enabled ? 'user_enabled' : 'user_disabled' };
      const updated = (await request('session.options.update', { sessionId, permissions }))?.success === true;
      session.sandbox = updated ? config : undefined;
      if (gone()) {
        return;
      }
      if (!updated) {
        throw new NotSent(SANDBOX_NOT_APPLIED);
      }
    }
    const state = obj((await request('session.sandbox.getState', { sessionId }))?.config)?.enabled;
    const on = state === true;
    if (gone()) {
      return;
    }
    if (config.enabled && !on) {
      // Passed on again with the next message.
      session.sandbox = undefined;
      throw new NotSent(SANDBOX_NOT_APPLIED);
    }
    this.sandbox = config.enabled ? config : undefined;
    const byPolicy = on || (state === undefined && this.sandboxNoted === 'policy');
    const by: SandboxOnBy | undefined = config.enabled ? 'user' : byPolicy ? 'policy' : undefined;
    const notes: string[] = [];
    if (by !== this.sandboxNoted) {
      const host = by && (await request('sandbox.getHostSupport', {}));
      if (gone()) {
        return;
      }
      notes.push(by ? sandboxOnNote(by, host?.supported === false ? (str(host.reason) ?? '') : undefined) : SANDBOX_OFF_NOTE);
      this.sandboxNoted = by;
    }
    if (kept && kept !== this.keptNoted) {
      notes.push(sandboxKeptNote(kept === 'off'));
    }
    this.keptNoted = kept;
    if (notes.length) {
      notes.forEach((text) => this.live.notice(text, 'info'));
      this.opts.onChange();
    }
  }

  /**
   * Gives the open session what its folder's repository holds, once the folder is trusted: in Copilot CLI, by the
   * environment, or by the user, who is asked when neither says so (askTrust). Settled once per opened session, but for a
   * Stop and a question closed without an answer: the message goes back, or goes on with only the user's own skills and
   * agents, and the next one asks again. After an error the session stays as it was opened, and the tab says so.
   */
  private async followFolderTrust(proc: RuntimeProc, sessionId: string): Promise<void> {
    const session = this.rtSession;
    const folder = proc.cwd;
    if (!session?.trusted) {
      return;
    }
    const request = (method: string, params: unknown) => this.requestWithin(proc, method, params, TRUST_WAIT_MS);
    const log = (line: string) => this.opts.log(`Folder trust: ${line}`);
    const byEnvironment = trustedByEnvironment(this.opts.env);
    const trust = byEnvironment ? 'untrusted' : await folderTrust(request, sessionId, folder, log);
    let answer: TrustAnswer | undefined = byEnvironment ? 'session' : undefined;
    if (trust === 'untrusted' && !answer && folder && this.opts.askTrust && this.rtSession === session && !this.stopping) {
      log('untrusted in Copilot CLI; asking the user.');
      answer = await this.askTrust(this.opts.askTrust, folder);
      this.started = Date.now();
      log(`the user answered: ${answer ?? 'nothing'}.`);
    }
    // The runtime went meanwhile, and the session with it.
    if (this.rtSession !== session) {
      return;
    }
    let on = trust === 'trusted';
    if (folder && (answer === 'session' || answer === 'remember')) {
      const how = await trustFolder(request, sessionId, folder, answer, log);
      on = how !== undefined;
      if (how === 'remember') {
        this.opts.onRemembered?.(folder);
      } else if (how && answer === 'remember') {
        this.live.notice("Copilot CLI couldn't add this folder to the ones it trusts, so it is trusted for this session only.", 'info');
      }
    }
    const wanted = on || answer === 'session' || answer === 'remember';
    on &&= await applyTrusted(request, sessionId, log, session.trusted);
    log(`${byEnvironment ? 'trusted by COPILOT_ALLOW_ALL' : `${trust} in Copilot CLI`}; what the repository holds ${on ? 'turned on' : 'left off'}.`);
    if (this.rtSession !== session) {
      return;
    }
    if (trust === 'unknown' || (wanted && !on)) {
      this.live.notice(`Copilot CLI didn't ${trust === 'unknown' ? 'say whether it trusts this folder' : 'confirm that this folder is trusted'}, ${OWN_ONLY}`, 'info');
    }
    const settled = trust !== 'untrusted' || !!answer || !this.opts.askTrust;
    if (settled) {
      session.trusted = undefined;
    }
    if (folder && (settled || !this.stopping)) {
      this.opts.onFolderTrust?.(folder, on, session.skillFolders);
    }
  }

  /** The user's answer about `folder`; undefined when there is none, also once the turn is stopped or the runtime gone. */
  private askTrust(ask: (folder: string) => Promise<TrustAnswer | undefined>, folder: string): Promise<TrustAnswer | undefined> {
    return new Promise((resolve) => {
      this.stopAsking = () => resolve(undefined);
      ask(folder).then(resolve, (err: Error) => {
        this.opts.log(`Folder trust: ${err.message}`);
        resolve(undefined);
      });
    });
  }

  /** A request whose promise rejects when no answer comes within `ms`; an answer after that is dropped. */
  private requestWithin(proc: RuntimeProc, method: string, params: unknown, ms: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = this.clock.setTimeout(() => reject(new Error(`${method}: no answer within ${ms / 1000} s`)), ms);
      void proc.rt
        .request(method, params)
        .then(resolve, reject)
        .then(() => this.clock.clearTimeout(timer));
    });
  }

  /**
   * The turn's model and effort, through `session.model.switchTo` when they differ from what the session is on. Default
   * (no model) changes nothing, as a turn with no --model does; a level picked with it applies to the session's model.
   */
  private async setRuntimeModel(proc: RuntimeProc, sessionId: string): Promise<void> {
    const s = this.rtSession!;
    if (this.turnEffort && !this.turnModel && s.model && isAutoModel(s.model)) {
      // Default on a session that is on Auto: the runtime would switch to Auto and drop the level without a word.
      this.dropEffortOnAuto(this.turnEffort);
    }
    const effort = this.turnEffort;
    const want = this.turnModel ?? (effort ? s.model : undefined);
    if (!want || (want === s.model && (!effort || effort === s.effort))) {
      return;
    }
    const reply = obj(await proc.rt.request('session.model.switchTo', { sessionId, modelId: want, ...(effort ? { reasoningEffort: effort } : {}) }));
    s.model = str(obj(reply?.modelState)?.modelId)?.trim() || want;
    s.effort = effort ?? s.effort;
  }

  /**
   * A `session.event` from the runtime: permission requests are answered; the running turn's records are applied. With no
   * turn running, one that shows the main agent at work starts a turn of Copilot CLI's own.
   */
  private onRuntimeEvent(sessionId: string | undefined, event: unknown): void {
    this.lastActivity = Date.now();
    const ev = obj(event);
    if (!ev || (sessionId && this.rtSession && sessionId !== this.rtSession.id)) {
      return;
    }
    const known = this.maybeSent.length && isUserMessageRecord(ev) ? this.maybeSent.indexOf(str(obj(ev.data)?.content) ?? '') : -1;
    if (known >= 0) {
      // It was sent after all, and is not the running turn's message.
      this.maybeSent.splice(known, 1);
      return;
    }
    if (ev.type === 'permission.requested') {
      this.answerPermission(sessionId ?? this.rtSession?.id, obj(ev.data), !!str(ev.agentId));
    } else if (ev.type === 'permission.completed') {
      this.permissionCompleted(obj(ev.data));
    } else if (ev.type === 'elicitation.requested') {
      this.askUser(sessionId ?? this.rtSession?.id, obj(ev.data), !!str(ev.agentId));
    } else if (ev.type === 'elicitation.completed') {
      this.questionClosed(obj(ev.data));
    }
    const main = !str(ev.agentId);
    const aborted = obj(ev.data)?.aborted === true;
    if (ev.type === 'session.background_tasks_changed') {
      this.readBackground();
    } else if (ev.type === 'assistant.idle') {
      if (main) {
        this.onMainIdle(aborted);
      }
    } else if (ev.type === 'session.idle') {
      this.onSessionIdle(aborted);
    } else if (this.busy || (main && WORKING.has(ev.type) && this.beginOwnTurn())) {
      if (main && WORKING.has(ev.type)) {
        this.rtIdle = undefined;
      }
      if (this.handleRecord(ev)) {
        this.opts.onChange();
      }
    } else {
      // A server's state can change between turns too (one that fails later, say), and so can the to-dos: a background
      // subagent's, or the main agent's as its turn ends.
      this.noteMcpStatus(ev);
      if (ev.type === 'session.todos_changed' && this.live.applyCopilot(ev)) {
        this.opts.onChange();
      }
    }
  }

  /** The main agent is done (`assistant.idle`), so its turn is over, whatever still runs in the background. */
  private onMainIdle(aborted: boolean): void {
    if (this.proc) {
      this.proc.tellsIdle = true;
    }
    this.noteIdle(aborted);
  }

  /**
   * `session.idle` waits for what runs in the background, so it can come long after the turn it is about, and while a later
   * one runs. Its `aborted` can be about an earlier turn too. It ends a turn only where `assistant.idle` never came: in a
   * runtime that has not said that yet, or after an error.
   */
  private onSessionIdle(aborted: boolean): void {
    if (!this.proc?.tellsIdle) {
      this.noteIdle(aborted);
    } else if (this.turnErrors.length) {
      this.noteIdle(false);
    }
  }

  /** An idle from before the runtime answered `session.send` belongs to an earlier turn. */
  private noteIdle(aborted: boolean): void {
    if (this.busy && this.rtAccepted) {
      this.rtIdle = { taken: this.taken, aborted };
      this.endIfOver();
    }
  }

  /**
   * Ends the running turn once it is over and it is known where its message is: taken by the session, which keeps it, or
   * not, and then it goes back to the box. Called whenever something of that has come: an idle, the answer to
   * withdrawMessage or to the abort. They come in any order, so while an answer to withdrawMessage is due nothing ends:
   * it can give back a message whose record has come already.
   *
   * An idle with the message not taken can be the end of an earlier turn, one of Copilot CLI's own that ended just as
   * the message went out, so the message may still be on its way. With Stop, only the abort says that it is not.
   */
  private endIfOver(): void {
    const idle = this.rtIdle;
    if (!this.busy || !this.rtAccepted || this.recall === 'asked') {
      return;
    }
    if (this.recall === 'back') {
      if (idle || this.rtAborted) {
        this.messageBack();
      }
    } else if (this.taken) {
      if (idle?.taken) {
        this.endTurnAtIdle(idle.aborted);
      }
    } else if (this.stopping) {
      if (this.rtAborted || idle?.aborted) {
        this.endTurnAtIdle(true);
      }
    } else if (idle && this.turnErrors.length > 0) {
      // The message was refused, unless the error was an earlier turn's: then it would still run.
      if (this.recall) {
        this.endTurnAtIdle(idle.aborted);
      } else {
        this.withdrawMessage();
      }
    } else if (idle && this.recall === undefined && this.takenTimer === undefined) {
      this.takenTimer = this.clock.setTimeout(() => {
        this.takenTimer = undefined;
        // At work again, it takes the message after that, and its next idle comes here.
        if (this.rtIdle && !this.taken && !this.stopping) {
          this.opts.log('Copilot CLI went idle without taking the message.');
          this.withdrawMessage();
        }
      }, TAKEN_WAIT_MS);
    }
  }

  private endTurnAtIdle(aborted: boolean): void {
    this.finishRuntimeTurn(!this.stopping && !aborted && this.turnErrors.length > 0, this.stopping || aborted);
  }

  /** The runtime gave the message back, so the turn ends with it in the box. */
  private messageBack(): void {
    this.live.giveBack(this.rtRecordId);
    this.taken = false;
    if (!this.stopping && !this.turnErrors.length) {
      this.live.notice(NOT_TAKEN, 'error');
    }
    this.finishRuntimeTurn(!this.stopping, this.stopping);
  }

  /**
   * Asks the runtime for the message back, which goes to the box only once it says so: still in its queue, or taken with
   * nothing answered yet, which ends that turn and takes the message out of the session again (seen). `removed: false` says
   * that the message was taken, unless an abort dropped it first, so this goes out before the abort. It ends nothing in the
   * background, as an abort would.
   *
   * One that says no, with no record of the message: with Stop the abort decides (endIfOver), and after an error the message
   * was refused. Without either, or with no answer in WITHDRAW_WAIT_MS, the turn ends and the tab says that the message may
   * have been sent; Stop waits for the abort then too.
   */
  private withdrawMessage(): void {
    const proc = this.proc;
    const sessionId = this.rtSession?.id;
    const text = this.inFlight;
    if (this.recall || !proc || !sessionId || text === undefined) {
      return;
    }
    const asked: Withdrawal = {};
    this.withdrawal = asked;
    this.recall = 'asked';
    this.recallTimer = this.clock.setTimeout(() => {
      this.recall = 'no';
      if (this.stopping || this.taken) {
        this.endIfOver();
      } else {
        this.mayHaveBeenSent(text);
      }
    }, WITHDRAW_WAIT_MS);
    void proc.rt
      .request('session.queue.withdrawMessage', { sessionId, messageId: this.rtMessageId, expectedPrompt: text })
      .then(
        (reply) => obj(reply)?.removed === true,
        (err: Error) => {
          this.opts.log(`session.queue.withdrawMessage: ${err.message}`);
          return false;
        },
      )
      .then((removed) => {
        this.opts.log(`The message ${removed ? 'is taken back' : 'was not given back'}.`);
        if (this.withdrawal === asked) {
          this.recall = removed ? 'back' : 'no';
          if (removed) {
            this.clock.clearTimeout(this.recallTimer);
          }
          this.endIfOver();
        } else if (removed && asked.sent) {
          // Too late for its turn, but it is out of the session, so it is not sent.
          const told = this.maybeSent.indexOf(text);
          if (told >= 0) {
            this.maybeSent.splice(told, 1);
          }
          this.live.giveBack(asked.record);
          this.opts.onUnsent([text]);
          this.opts.onChange();
        }
      });
  }

  /**
   * Nobody knows whether the runtime has the message. It counts as sent, or it could run and be in the box as well, until
   * the runtime gives it back after all or exits without having taken it.
   */
  private mayHaveBeenSent(text: string): void {
    this.maybeSent.push(text);
    this.taken = true;
    this.bindNew();
    this.live.notice(MAYBE_SENT, 'error');
    this.finishRuntimeTurn(true, false);
  }

  /**
   * Copilot CLI goes on by itself when a background command or subagent has ended, with no message of the user's: that is
   * a turn too, which messages wait for and Stop ends. It has no message to give back, and no model or effort of its own.
   * If its end never came, Stop would still end it (abortRuntimeTurn). False once the chat has ended.
   */
  private beginOwnTurn(): boolean {
    if (this.disposed || !this.rtSession) {
      return false;
    }
    this.opts.log('Copilot CLI goes on by itself.');
    this.busy = true;
    this.ownTurn = true;
    this.inFlight = undefined;
    this.taken = true;
    this.turns++;
    this.tail = [];
    this.turnErrors = [];
    this.started = Date.now();
    this.newRuntimeTurn();
    this.rtSent = true;
    this.rtAccepted = true;
    this.live.mode = this.mode;
    this.live.asks = true;
    this.opts.onChange();
    return true;
  }

  /**
   * Stop ends a reply with the subagents and commands it has in the background, but for a detached one, a server.
   * Most are gone by then (abortRuntimeTurn). A message stopped before it was sent, or before the session took it, leaves
   * them running, so what is left is stopped here.
   */
  private stopAttached(): void {
    const proc = this.proc;
    const sessionId = this.rtSession?.id;
    if (!proc || !sessionId || this.disposed) {
      return;
    }
    void this.stopTasks(proc, sessionId, (t) => !t.detached)
      .catch((err: Error) => this.opts.log(`Background tasks: ${err.message}`))
      .then(() => this.readBackground());
  }

  /**
   * Calls `f` in `ms` from now, unless cleared by then. `restart` starts the time again, with another limit if given.
   */
  private timeLimit(ms: number, f: () => void): TimeLimit {
    let over = false;
    let timer: unknown;
    const start = (next: number) => {
      timer = this.clock.setTimeout(() => {
        over = true;
        f();
      }, next);
    };
    start(ms);
    return {
      restart: (next = ms) => {
        if (!over) {
          this.clock.clearTimeout(timer);
          start(next);
        }
      },
      clear: () => {
        over = true;
        this.clock.clearTimeout(timer);
      },
    };
  }

  /**
   * What the runtime has running now, of what `which` picks, once the commands among it have ended with all they started.
   * `limit` is the caller's: it is longer while that goes on (TREES_KILL_MS).
   */
  private async endCommands(proc: RuntimeProc, sessionId: string, which: (t: BackgroundTask) => boolean, limit?: TimeLimit): Promise<BackgroundTask[]> {
    const listed = runningTasks(await this.requestWithin(proc, 'session.tasks.list', { sessionId }, TASKS_WAIT_MS)).filter(which);
    const tasks = listed.filter((t) => this.stillItself(t));
    const others = listed.filter((t) => !tasks.includes(t)).map((t) => this.withoutLostPid(t));
    for (const t of others) {
      this.opts.log(`Background command ${t.id} (detached): its process id may be another program's, so nothing is ended by it.`);
    }
    const pids = tasks.flatMap((t) => (t.pid === undefined ? [] : [t.pid]));
    if (pids.length && this.opts.killTrees) {
      const longer = this.windowCloses ? undefined : limit;
      longer?.restart(TREES_KILL_MS);
      await this.opts.killTrees(pids);
      longer?.restart();
    }
    if (proc.closing) {
      proc.mayRun = others;
    }
    return tasks;
  }

  /**
   * Looks every DETACHED_LOOK_MS whether the detached commands' processes are still there. Copilot CLI lists such a command
   * as running for about 5 s after its process has ended (seen), and the system may have given the id to another program by
   * then, which ending the chat must not end. An id is only free once its process has gone, so one that was taken at every
   * look is still the command's: Windows gave one out again after some 900 process starts (seen), not within a second. The
   * start times would say the same, but reading them takes a PowerShell on Windows, 1 to 2 s on a busy computer.
   */
  private watchDetached(): void {
    this.clock.clearTimeout(this.lookTimer);
    this.lookTimer = undefined;
    const there = this.detached.filter((t) => this.lookAt(t));
    if (there.length) {
      this.lookTimer = this.clock.setTimeout(() => this.watchDetached(), DETACHED_LOOK_MS);
    }
  }

  /** One look at a detached command's process: whether it is there now and was at every look before. */
  private lookAt(t: BackgroundTask): boolean {
    const key = detachedKey(t);
    const there = this.thereSoFar.get(key) !== false && t.pid !== undefined && (this.opts.isRunning ?? processRunning)(t.pid);
    this.thereSoFar.set(key, there);
    return there;
  }

  /**
   * Whether a listed command's process id is surely still its own, so that it can be ended by it. One never looked at can't
   * be told. An attached one is not looked at: the delay was seen only for a detached one.
   */
  private stillItself(t: BackgroundTask): boolean {
    return !t.detached || t.pid === undefined || (this.thereSoFar.has(detachedKey(t)) && this.lookAt(t));
  }

  /** The task, without its process id if that may be another program's. */
  private withoutLostPid(t: BackgroundTask): BackgroundTask {
    return this.stillItself(t) ? t : { ...t, pid: undefined };
  }

  /**
   * Stops what `which` picks of what the runtime has running. The commands' processes go first (killCommandTrees). Told
   * then, Copilot CLI takes them for stopped and does not go on by itself about them; a detached one it often refuses to
   * stop once a reply was aborted (seen), but its process is gone by then.
   */
  private async stopTasks(proc: RuntimeProc, sessionId: string, which: (t: BackgroundTask) => boolean = () => true, limit?: TimeLimit): Promise<void> {
    const tasks = await this.endCommands(proc, sessionId, which, limit);
    await Promise.all(
      tasks.map(async (t) => {
        const done = obj(await proc.rt.request('session.tasks.cancel', { sessionId, id: t.id }))?.cancelled === true;
        this.opts.log(`Background ${t.kind} ${t.id}${t.detached ? ' (detached)' : ''}: ${done ? 'stopped' : 'Copilot CLI did not stop it'}`);
      }),
    );
  }

  /** Asks what runs in the background, for the tab to say. Several changes come at once; one more read has them all. */
  private readBackground(): void {
    const proc = this.proc;
    const sessionId = this.rtSession?.id;
    if (!proc || !sessionId || proc.closing) {
      return;
    }
    if (this.readingTasks) {
      this.readingTasks.again = true;
      return;
    }
    const reading: { again?: boolean } = {};
    this.readingTasks = reading;
    void this.requestWithin(proc, 'session.tasks.list', { sessionId }, TASKS_WAIT_MS)
      .then((reply) => {
        const running = runningTasks(reply);
        const now = running.filter((t) => !t.foreground);
        if (this.proc === proc) {
          this.detached = running.filter((t) => t.detached);
          this.watchDetached();
        }
        if (this.proc === proc && JSON.stringify(now) !== JSON.stringify(this.background)) {
          this.background = now;
          this.opts.onChange();
        }
      })
      .catch((err: Error) => this.opts.log(`Background tasks: ${err.message}`))
      .then(() => {
        this.readingTasks = undefined;
        if (reading.again) {
          this.readBackground();
        }
      });
  }

  /**
   * Answers a permission request by the mode the chat is in now (permissionAnswer). In Ask me the user answers it, on a
   * card (SA-390), unless "Allow for this session" covers it. So it is in Assisted, unless Copilot CLI says that its
   * judge's yes may be used (judgeAllows), which it never may for a hook's question. That one gets a card in Allow all
   * tools too (SA-888). Nobody is there to answer once the chat has ended, so it is declined then. One that arrives while
   * the turn is being stopped is rejected with it, in every mode.
   */
  private answerPermission(sessionId: string | undefined, data: Record<string, unknown> | undefined, subagent: boolean): void {
    const requestId = str(data?.requestId);
    const proc = this.proc;
    if (!proc || !sessionId || !requestId || data?.resolvedByHook === true) {
      return;
    }
    const ask = obj(data?.permissionRequest) ?? {};
    const inFolder = (p: string) => isInFolder(proc.cwd, p);
    const reply = (answer: PermissionAnswer) => this.sendAnswer(proc, sessionId, requestId, ask, answer);
    if (this.stopping || proc.closing) {
      reply({ kind: 'reject' });
      return;
    }
    const answer = permissionAnswer(this.mode, ask, inFolder);
    if (answer !== 'ask') {
      reply(answer);
      if (!asksOnCard(this.mode) && asksToLeave(ask)) {
        this.live.noteKeptIn(ask);
        this.opts.onChange();
      }
      return;
    }
    if (this.disposed) {
      reply({ kind: 'user-not-available' });
      return;
    }
    const session = sessionApproval(ask, inFolder);
    if (session?.keys.every((k) => this.sessionAllowed.has(k))) {
      reply({ kind: 'approve-once' });
      return;
    }
    if (this.mode === 'assisted' && !obj(data?.approvalPolicy)) {
      // Copilot CLI before 1.0.129 has the judge, but not its own word on whether the yes may be used.
      this.noAssisted(ASSISTED_TOO_OLD);
    }
    if (this.mode === 'assisted' && judgeAllows(data)) {
      this.sendAnswer(proc, sessionId, requestId, ask, { kind: 'approve-once' }, 'judge');
      return;
    }
    const files = copilotFiles(ask);
    const judge = this.mode === 'assisted' ? judgeText(data?.assistedApprovalAssessment, ask.kind) : undefined;
    const card: CopilotCard = {
      kind: String(ask.kind),
      ...(session ? { session } : {}),
      ...(files ? { files } : {}),
      ...(subagent ? { subagent } : {}),
      ...(judge ? { judge } : {}),
    };
    if (this.live.addCard(requestId, ask, card, outsidePath(ask, inFolder))) {
      this.asked.set(requestId, { proc, sessionId, ask });
      this.opts.log(`Permission ${String(ask.kind)} (${this.mode}): asking the user`);
      this.opts.onChange();
    }
  }

  /**
   * A request was settled. One whose card still waits was answered some other way than on it, or its subagent was stopped,
   * so the card closes.
   */
  private permissionCompleted(data: Record<string, unknown> | undefined): void {
    const card = this.live.pendingPermissions().find((c) => c.requestId === str(data?.requestId));
    if (card) {
      this.asked.delete(card.requestId);
      card.state = 'cancelled';
      card.why = str(obj(data?.result)?.kind) === 'cancelled' ? 'What asked for it was stopped first.' : 'Answered outside this chat.';
      this.opts.onChange();
    }
  }

  /**
   * Shows a form of Copilot's `ask_user` on a question card, in every permission mode. Declined, which tells the model that
   * nobody is there, once the chat has ended, and when it is not `ask_user`'s: an MCP server's own question
   * (`elicitationSource`), one that opens a web page, or a subagent's, which has no such tool (SA-887). One that comes
   * while the turn is being stopped is left to the abort.
   */
  private askUser(sessionId: string | undefined, data: Record<string, unknown> | undefined, subagent: boolean): void {
    const requestId = str(data?.requestId);
    const proc = this.proc;
    if (!proc || !sessionId || !data || !requestId) {
      return;
    }
    const others = subagent || data.elicitationSource !== undefined || (data.mode !== undefined && data.mode !== 'form');
    if (this.stopping && !others) {
      return;
    }
    if (others || this.disposed || proc.closing) {
      this.sendFormResult(proc, sessionId, requestId, { action: 'decline' });
      return;
    }
    const form = copilotForm(data);
    if (!form.questions.length) {
      // Nothing to answer. The reply can still say what its message says.
      this.sendFormResult(proc, sessionId, requestId, { action: 'cancel' });
      return;
    }
    if (this.live.addQuestions(requestId, data, form)) {
      this.questions.set(requestId, { proc, sessionId });
      this.opts.log('Question: asking the user');
      this.opts.onChange();
    }
  }

  /** A form is over. One whose card still waits was not answered on it, so the card closes, as in permissionCompleted. */
  private questionClosed(data: Record<string, unknown> | undefined): void {
    const requestId = str(data?.requestId);
    const card = this.live.pendingPermissions().find((c) => !!c.questions && c.requestId === requestId);
    if (card) {
      this.questions.delete(card.requestId);
      card.state = 'cancelled';
      card.why = data?.action === 'accept' ? 'Answered outside this chat.' : 'What asked for it was stopped first.';
      this.opts.onChange();
    }
  }

  /** The running runtime turn has ended: idle, stopped, failed, or its process gone. */
  private finishRuntimeTurn(failed: boolean, stopped: boolean): void {
    if (!this.busy) {
      return;
    }
    if (this.withdrawal && this.taken) {
      Object.assign(this.withdrawal, { sent: true, record: this.rtRecordId });
    }
    this.newRuntimeTurn();
    const byStop = this.stopping;
    this.stopping = false;
    // A request nobody answered in time is still told so: Copilot CLI may be holding something on it. A background
    // subagent's can still be answered, unless the turn was stopped, which stops the subagent too.
    this.answerWaiting({ kind: 'user-not-available' }, 'The turn ended before it was answered.', stopped);
    if (failed && !this.taken) {
      // Nothing was done with the message (a refused model, a failed resume): it and the waiting ones go back.
      const unsent = [...(this.inFlight !== undefined ? [this.inFlight] : []), ...this.queue.splice(0)];
      this.live.dropUnsent();
      if (unsent.length) {
        this.opts.onUnsent(unsent);
      }
    } else if (stopped && !this.taken && this.inFlight !== undefined) {
      // Stopped before the session took it: the runtime dropped it, so it goes back to the box.
      this.live.dropInFlight();
      this.opts.onUnsent([this.inFlight]);
    }
    if (!this.taken && this.sessionId === undefined && this.rtSession) {
      // A new session that never took a message is not kept: the next message creates another, as a process per message
      // would (resuming it would keep a refused model as its own, SA-357).
      const dropped = this.rtSession.id;
      this.rtSession = undefined;
      this.wroteAssisted = false;
      this.proc?.rt.request('session.detach', { sessionId: dropped }).catch(() => undefined);
    }
    if (failed && !this.ownTurn) {
      this.noteRefusedModel();
      this.noteRefusedEffort();
    }
    this.afterTurn(failed, stopped);
    if (byStop) {
      this.stopAttached();
    } else if (this.taken) {
      this.readBackground();
    }
    this.opts.onChange();
    if (this.disposed) {
      if (this.proc) {
        this.closeRuntime(this.proc);
      }
    } else {
      this.pump();
    }
  }

  /**
   * Stop on a runtime turn: once its message is sent, stopSent. The runtime is killed if the turn has not ended
   * ABORT_WAIT_MS after the abort, or after Stop when it never came to that.
   */
  private abortRuntimeTurn(): void {
    const proc = this.proc;
    if (!proc || this.stopping) {
      return;
    }
    this.stopping = true;
    const sessionId = this.rtSession?.id;
    if (this.rtAccepted && sessionId) {
      this.stopSent(proc, sessionId);
    } else {
      // Nothing sent yet: runtimeTurn sees `stopping` once the request it waits on (resume, create, switchTo) answers,
      // and ends the turn there. Sent and not answered: its answer goes on with stopSent, since only it has the id to ask
      // for the message with. One that never answers is what the kill below is for.
      this.opts.log(`Stopping the turn before its message was ${this.rtSent ? 'accepted' : 'sent'}.`);
      this.stopAsking?.();
      this.killUnlessEnded(proc);
    }
  }

  /**
   * Stops a turn whose message the runtime has: a message not taken yet is asked for back at once, the commands the turn
   * runs or has in the background end, but for a detached one, then `session.abort`. The commands go before the abort
   * because it ends only their shells (killCommandTrees). With none known to run, a message not taken is aborted at once.
   */
  private stopSent(proc: RuntimeProc, sessionId: string): void {
    this.opts.log('Stopping the turn: ending its commands, then asking the runtime to abort it.');
    this.clock.clearTimeout(this.abortTimer);
    if (!this.taken) {
      this.withdrawMessage();
    }
    const turn = this.turns;
    const current = () => this.proc === proc && this.busy && this.turns === turn;
    let sent = false;
    const abort = () => {
      limit.clear();
      // A turn that ended meanwhile is not aborted: the next one could be.
      if (sent || !current()) {
        return;
      }
      sent = true;
      proc.rt.request('session.abort', { sessionId }).then(
        () => {
          if (current()) {
            this.rtAborted = true;
            this.endIfOver();
          }
        },
        (err: Error) => this.opts.log(`session.abort: ${err.message}`),
      );
      this.killUnlessEnded(proc);
    };
    const limit = this.timeLimit(this.windowCloses ? TREES_STOP_CLOSING_MS : TREES_STOP_MS, abort);
    if (!this.taken && !this.background.some((t) => t.kind === 'command' && !t.detached)) {
      abort();
      return;
    }
    this.endCommands(proc, sessionId, (t) => !t.detached, limit)
      .catch((err: Error) => this.opts.log(`Background tasks: ${err.message}`))
      .then(abort);
  }

  /** Kills the runtime when the turn that is being stopped has not ended ABORT_WAIT_MS from now. */
  private killUnlessEnded(proc: RuntimeProc): void {
    this.abortTimer = this.clock.setTimeout(() => {
      if (this.proc === proc && this.busy && this.stopping) {
        this.opts.log('The turn did not end after the abort; killing the runtime.');
        this.killRuntime(proc);
      }
    }, ABORT_WAIT_MS);
  }

  /**
   * Shuts the runtime down: what it has running in the background stopped, since a detached command would go on with
   * nothing left that knows of it; then the session detached (Copilot CLI writes its session.shutdown) and the runtime
   * asked to exit, then killed if it has not RUNTIME_CLOSE_MS later. The first step has a limit of its own (TASKS_STOP_MS),
   * so that the others are the same when it gets no answer.
   */
  private closeRuntime(proc: RuntimeProc): void {
    if (proc.closing || proc.exited) {
      return;
    }
    proc.closing = true;
    this.waitFor(proc);
    const sessionId = this.rtSession?.id;
    this.opts.log('Closing the runtime.');
    if (!sessionId) {
      this.shutDown(proc);
      return;
    }
    proc.mayRun = this.background.filter((t) => t.kind === 'command');
    let done = false;
    const next = (why?: string) => {
      if (!done) {
        done = true;
        limit.clear();
        if (why) {
          this.opts.log(`Stopping what runs in the background: ${why}`);
        }
        this.shutDown(proc, sessionId);
      }
    };
    const limit = this.timeLimit(this.windowCloses ? TASKS_STOP_CLOSING_MS : TASKS_STOP_MS, () => next('not done in time'));
    this.stopTasks(proc, sessionId, undefined, limit).then(
      () => next(),
      (err: Error) => next(err.message),
    );
  }

  /** closeRuntime's last steps. */
  private shutDown(proc: RuntimeProc, sessionId?: string): void {
    if (proc.exited) {
      return;
    }
    void this.syncAssisted()
      .then(() => (sessionId ? proc.rt.request('session.detach', { sessionId }) : undefined))
      .catch(() => undefined)
      .then(() => {
        const shutdown = proc.rt.request('runtime.shutdown', {});
        // End of input too: one more way out for a runtime that outlives the kill timer below (the host gone first).
        proc.rt.endInput();
        return shutdown;
      })
      .catch(() => undefined);
    this.clock.setTimeout(() => {
      if (!proc.exited) {
        this.opts.log('The runtime did not exit; killing it.');
        this.killRuntime(proc);
      }
    }, RUNTIME_CLOSE_MS);
  }

  /** Kills the runtime's process tree; an exit not heard KILL_WAIT_MS later is taken as heard. */
  private killRuntime(proc: RuntimeProc): void {
    this.waitFor(proc);
    proc.killed = true;
    try {
      proc.rt.child.kill();
    } catch {
      // Already gone.
    }
    this.clock.setTimeout(() => proc.gone('no exit reported after the kill', null, 'SIGTERM'), KILL_WAIT_MS);
  }

  /** The runtime has exited: a running turn ends (stopped, or failed with the reason), and the next message starts another. */
  private onRuntimeExit(proc: RuntimeProc, why: string, code: number | null, signal: string | null): void {
    this.proc = undefined;
    this.rtSession = undefined;
    if (!proc.ready) {
      if (!this.disposed) {
        this.fallBack(`Copilot CLI's long-lived mode ended before it was ready (${why})`);
      } else {
        this.opts.onChange();
      }
      return;
    }
    this.opts.log(`Runtime exited: ${why}`);
    this.stopAsking?.();
    this.answerWaiting({ kind: 'user-not-available' }, 'GitHub Copilot CLI exited before it was answered.');
    // A kill on Windows takes every process Copilot CLI started, the detached ones too.
    const treeKilled = proc.killed && process.platform === 'win32';
    const running = (proc.closing ? (proc.mayRun ?? []) : this.background).map((t) => this.withoutLostPid(t));
    const left = treeKilled ? [] : running;
    this.background = [];
    this.detached = [];
    this.clock.clearTimeout(this.lookTimer);
    this.thereSoFar.clear();
    const stopped = this.busy && this.stopping;
    if (!stopped && !proc.closing && (this.busy || left.length)) {
      const tail = this.tail.length ? ` ${this.tail.join(' ')}` : '';
      this.live.notice(`GitHub Copilot CLI ${code === null ? `stopped (${signal ?? 'killed'})` : `exited with code ${code}`}.${tail}`, 'error');
    }
    // Stop says itself that the others end.
    const told = leftRunningText(stopped ? left.filter((t) => t.detached) : left);
    if (this.disposed) {
      // What the tab still shows of an ended chat goes with it. Told in one go, as the tab has room for one notice.
      const says = [told, this.stillAssisted()].filter(Boolean).join(' ');
      if (says) {
        this.opts.onLeft?.(says);
      }
    } else if (told) {
      this.live.notice(told, 'info');
    }
    const taken = treeKilled && !this.disposed ? running.filter((t) => t.detached) : [];
    if (taken.length) {
      this.live.notice(endedWithStopText(taken), 'info');
    }
    if (this.busy) {
      if (this.recall === 'back') {
        // Out of the session already, with the turn's end still to come: not sent, as in messageBack.
        this.live.giveBack(this.rtRecordId);
        this.taken = false;
      }
      this.finishRuntimeTurn(!stopped, stopped);
    } else {
      this.opts.onChange();
      this.pump();
    }
    if (!this.disposed) {
      // Another mode was picked, and it went before it was out of Assisted. A message that waited has started the next one.
      this.noteStillAssisted();
    }
    if (this.maybeSent.length) {
      // Not taken before it exited, so never.
      this.opts.onUnsent(this.maybeSent.splice(0));
    }
  }
}

/**
 * Whether `p` (absolute, or relative to `root`) is `root` or inside it. Case-insensitive on Windows, but for a folder in
 * WSL, where Linux tells `Proj` from `proj`: path.relative ignores that, so pathKey has to agree. That goes for a Windows
 * folder seen through WSL (`/mnt/c/…`) too, and `\\wsl$\…` is outside `\\wsl.localhost\…`: both strict, never too wide.
 * A path a shell would expand (`~/…`, `%VAR%\…`) is taken as outside, since where it points is not known here. Links
 * and junctions are not resolved.
 */
export function isInFolder(root: string | undefined, p: string, posix = process.platform !== 'win32'): boolean {
  if (!root || /^~/.test(p.trim()) || /%[^%\\/]+%/.test(p)) {
    return false;
  }
  const os = posix ? path.posix : path.win32;
  const full = os.resolve(root, p);
  const rel = os.relative(root, full);
  if (rel !== '' && (rel.startsWith('..') || os.isAbsolute(rel))) {
    return false;
  }
  const folder = pathKey(os.resolve(root), posix).replace(/\/$/, '');
  return `${pathKey(full, posix)}/`.startsWith(`${folder}/`);
}
