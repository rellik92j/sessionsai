// A stand-in for `claude -p --resume <id> --input-format stream-json --output-format stream-json …`, for the end-to-end
// harness (docs/dev/e2e.md). It never calls a model: each user turn plays a fixed script, chosen by a word in the
// message, with the stdout events and session-log records Claude Code writes (docs/dev/claude-stream-json.md). The
// record shapes are real; every text, id and path is synthetic.
//
// The extension starts it only when SESSIONSAI_E2E_CLAUDE names this file. It writes what happened to it (start,
// each turn's end, an interrupt, an answer to a permission request, stdin closing, exit) to the JSON-lines file named
// by SESSIONSAI_E2E_EVENTS, which the harness reads to check what the process saw.
//
// Scripts, picked by the first matching word in the user's message:
//   "question"    Claude asks two questions with AskUserQuestion (one choice of two, and fruits where any may be
//                 picked), and the reply repeats the answers it got (`question-answered` notes them), or says they
//                 were skipped
//   "three questions" as "question", with a third one (the place) in the same card; checked before "question";
//                 with "behind a permission", a Bash call asks for permission first and the card waits behind it
//   "two questions" a text and a question (the colour), then once answered, another text with a second question
//                 (the place) close behind it, then a line repeating the answers (SA-227); checked before "question"
//   "permission"  a Bash call that asks for permission (can_use_tool); the reply depends on Allow or Deny, and with
//                 "slowly" in the message as well, it goes on for REPLY_LINES more lines after the answer; with
//                 "session" as well, the request offers Claude Code's suggestions (a Bash rule, Accept edits), and
//                 those granted for the process by Allow for this session hold until it exits
//                 (a later "permission" turn runs without asking, and the next init reports the mode); a rule sent
//                 back for localSettings (Always allow) is only noted as `settings-write`, never written to a file
//                 "remote answers" as well, with Remote Control on: the remote side answers the request first, so it
//                 is withdrawn (control_cancel_request) and the tool runs
//   "edit file"   an Edit of a file in the session's folder that asks for permission; allowed, it runs with the
//                 answer's updatedInput, and says so when that differs from what it asked (SA-123); with
//                 "markdown" as well, the file is a .md one, not a .txt one (SA-172)
//   "long tool"   a Bash call that runs LONG_TOOL_MS; a user line written while it runs joins the turn at the tool
//                 result (a queued_command attachment and a late replay), and one reply and one result answer all;
//                 with "changing a file" as well, a Write changes a file in the session's folder before the call, and
//                 another changes it again once a line has joined, both under the prompt's checkpoint (SA-418)
//   "foreground subagent" an Agent call that runs in the foreground: its own log (subagents/agent-<id>.jsonl, with
//                 its meta file) gains a Read and then a Bash call, SUBAGENT_STEP_MS apart, then its reply; only then
//                 does the main log get the call's result, and a one-line reply ends the turn (SA-232); "long
//                 foreground subagent" adds LONG_SUBAGENT_STEPS more Bash steps, about a minute (SA-280); "nested
//                 foreground subagent" has that subagent first start one of its own in the foreground, which runs
//                 those long Bash steps (spawn depth 2, its meta file naming its parent) before the outer one goes on
//                 (SA-295)
//   "background agent" an Agent call with `run_in_background: true` that reports back a while after the turn has ended,
//                 in a turn of the stand-in's own (SA-233); "background agent that asks": its agent asks for permission
//                 while the turn runs, and "background fork that asks": it asks a question instead. Either goes on, and
//                 reports back, only once it is answered, however long after the turn's end (SA-892)
//   "messageable agent" a background Agent call whose agent keeps running (a Bash step every MESSAGEABLE_STEP_MS)
//                 after the turn ends, takes in messages passed on to it, and ends by itself later ("quick": sooner)
//   "background shells" two Bash calls with `run_in_background: true` (SA-294), each launched as Claude Code 2.1.337
//                 launches one (task_started, local_bash, backgrounded; the result's backgroundTaskId), then a one-line
//                 reply; the shells "run" until stopped. Noted as `shells-running` with their task ids; "background
//                 shells that report" (SA-439): stopping one queues a turn of the stand-in's own (shellReportTurn)
// A stop_task control request stops either kind of subagent where it is (SA-280): its task events at once, its log and
// meta file as Claude Code leaves a stopped run's; a foreground one's call gets Claude Code's stop text as its result
// and the turn goes on, and a background one's stop starts a turn of its own (stoppedTurn). Noted as `stop-task` and
// `subagent-stopped`. For a background shell's task id (SA-294) it sends the same events and writes only the main log's
// `queue-operation` `enqueue` of the killed notification, with no turn, as Claude Code does for a shell stopped while
// the session is idle (doc section 1b). Noted as `stop-task` (`kind: 'shell'`).
//   a client-composed turn asking to pass a message on "with SendMessage" (SA-279): a SendMessage call that puts the
//                 message in that agent's inbox, checked before every other script
//   anything else a slow reply: REPLY_LINES lines, one every LINE_MS; with "slowly" in the message, one every
//                 SLOW_LINE_MS, for a scenario with many steps to take while it runs; with "quick reply", one every
//                 QUICK_LINE_MS, for a scenario that only waits for the turn to end (SA-799)
//   "limits"      a slow reply that also sends a rate_limit_event (doc section 11) before its result: 42% of the
//                 5-hour window in the first such turn, 86% in later ones, and 12% of the weekly window
// A get_usage control request is answered with the figures the last rate_limit_event gave (none before one), as a
// subscription's; while <CLAUDE_CONFIG_DIR>/e2e-api-billing exists, as an API-key login's (apiBilled, SA-160), and
// then the `initialize` reply carries that login's `account` and each init its `apiKeySource` (API_ACCOUNT). While
// <CLAUDE_CONFIG_DIR>/e2e-extra-usage says `on` or `off`, a plan's reply also has the extra usage blocks (SA-161), and
// while <CLAUDE_CONFIG_DIR>/e2e-model-scoped says `on` or `none`, one per-model weekly limit or none (SA-162).
// Started with no --resume and --no-session-persistence ("Check now"), it only answers initialize (with the login's
// account) and get_usage; see below. Started so without --setting-sources (the `/` menu's probe, SA-187), it only
// answers initialize with the commands below. Started so with `--setting-sources user` (the chat bar's defaults probe,
// SA-266) in a folder other than Check now's own `sessionsai-usage-*`, it only answers get_settings, with the model and
// the model's own default effort.
// In a chat, get_settings says that it took the `--settings` file, or, for one with `language: "e2e-refused"`, that it
// refused it for that key (SA-622). Noted as `settings-asked`, with `refused`.
// A remote_control control request turns Remote Control on or off (docs/dev/claude-stream-json.md section 10), with a
// synthetic link on example.invalid; it never connects anywhere.
// `--model` and the set_model control request pick the model init and the assistant records report: an alias resolves
// to claude-<alias>-stand-in, a name with "unknown" in it is refused, and with neither it is claude-stand-in.
// A new session started with `--name` logs the name as its custom title before anything else (doc section 15a).
// `--fork-session` with `--resume` makes the session a fork (docs/dev/claude-fork.md, SA-737): at its first message a new
// log, under `--session-id` when given, gets the original's conversation, up to `--resume-session-at` when given, and the
// original's log is left alone. An original or a point that is not there is an error result with no init and exit 1, and
// an id that has a log is refused on stderr. Noted as `forked` or `fork-refused`.
// A plain `--resume` of a session that has no log is refused the same way (SA-809), noted as `resume-refused`.
// With no --permission-mode, --model or --effort, the folder's `.claude/settings.json` decides each, if it sets one;
// for the mode, `<CLAUDE_CONFIG_DIR>/settings.json` (the user's settings) decides next.
// `--effort` and an apply_flag_settings control request with `effortLevel` set the level each assistant record logs as
// its `effort` (doc section 16a), from the next turn; with neither, the records have none. The request is noted as
// `effort-set`. A null `effortLevel` sets `medium`, the model's own default, as Claude Code 2.1.336 does, never the
// settings' level.
// "unlogged replay" in a message (any script) makes its isReplay echo name a uuid other than its log record's, and
// come before the record is written, so the chat can only find the prompt in the log by its text.
// A message that starts with one of SKILLS is logged and echoed as the command's tags, with the skill's text after it
// as a meta record, as Claude Code does.
// While <CLAUDE_CONFIG_DIR>/e2e-session-start-hooks lists hooks, each process runs them as its SessionStart hooks
// before its first turn (sessionStartHooks, SA-417).
// "behind a task notification" in a message makes the stand-in run a turn of its own first, for a background task's
// notification: it holds until released, and then the process exits with code 1, before the message ran (SA-533).
// "never begins a turn" makes it say nothing more from then on: no turn, no reply to any request, and no exit when stdin
// closes, so the extension has to kill it (SA-576). Noted as `silent`, and what it is then sent as `unanswered`.
// "during a task notification" makes it run such a turn with a Bash call in it, which runs until released: the message
// joins that turn at the tool result and never has one of its own (SA-534).
// "starts late" makes the message's turn begin only once <CLAUDE_CONFIG_DIR>/e2e-start-<session id> exists: no `init`
// until then, and an interrupt is answered but stops nothing, as with Claude Code before a turn has begun (SA-670).
// Noted as `turn-waiting`.
// "until released" in a slow reply's message makes it hold after HELD_LINES lines, in a "long tool" message makes
// its tool run, in a "background agent" message makes the report's own turn hold after its first line (SA-466), and
// in a "todo" message makes the turn hold after each TodoWrite (SA-470),
// until <CLAUDE_CONFIG_DIR>/e2e-release-<session id> exists (the scenario writes it once in position) or an interrupt
// comes; noted as `reply-held` and `reply-released` (SA-384).
// "lingering" in a message (either script) makes the process wait LINGER_MS after its last turn ends and stdin has
// closed, before it exits: a window in which the reply is over but the process is still there.
// An interrupt control request stops either script where it is, as Claude Code does.
// rewind_files and rewind_conversation are answered as Claude Code 2.1.337 answers them (SA-324; see "rewind" below):
// with CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING on (1, true, yes or on), each prompt is a checkpoint that an
// "edit file" turn's file goes back to.
// A session whose log has "no auto mode" in it (its synthetic first prompt) refuses --permission-mode auto: it runs
// in default and its init reports default.
// A session whose log has "the next start finds unfinished" in it (its synthetic first prompt) gets Claude Code's notice
// about the background agents the log has no end for, before the first message (unfinishedNotice, SA-896).
// Every init lists the same slash commands and skills (SLASH_COMMANDS), for the message box's `/` menu, and the
// `initialize` control request is answered with their descriptions, argument hints and aliases (COMMAND_DETAILS).
// In a folder whose `.mcp.json` names MCP servers, a chat's init also lists a prompt for each (MCP_PROMPTS); the
// `initialize` reply does not, since it comes before the servers connect, and a `commands_changed` event after it
// lists them under their display names, as Claude Code does (SA-326). The `/` menu's probe lists none.
// Two environment variables, set only by the screenshot script (docs/dev/screenshots.md), change what it shows:
// SESSIONSAI_E2E_MODEL replaces claude-stand-in as the model with no --model, and SESSIONSAI_E2E_PERMISSION_INPUT (a
// JSON object, `command` and `description`) replaces the Bash input the "permission" script asks about.

import { appendFileSync, readdirSync, readFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const REPLY_LINES = 12;
const LINE_MS = 450;
// A "slowly" slow reply's pace: about 18 s in all, so a scenario's steps under a loaded machine end well inside it.
const SLOW_LINE_MS = 1500;
// A "quick reply" slow reply's pace: about 0.3 s in all.
const QUICK_LINE_MS = 25;
// Under the extension's 3 s grace for a process whose stdin has closed, after which it kills the process.
const LINGER_MS = 2500;
const MODEL = process.env.SESSIONSAI_E2E_MODEL || 'claude-stand-in';
const VERSION = '2.1.332';
// What every init lists after a `/` (docs/dev/claude-stream-json.md section 18): synthetic names, real shape.
// `e2e-skill-notes` comes ahead of `e2e-skill`, as a folder's own skills come ahead of the built-ins, so the menu has
// to put a name typed out in full first for one Enter to send it.
const SLASH_COMMANDS = ['e2e-skill-notes', 'e2e-skill', 'e2e-command', 'compact', 'context', 'clear', 'color'];
const SKILLS = ['e2e-skill-notes', 'e2e-skill'];
const TERMINAL_COMMANDS = ['color'];
// What the `initialize` control reply says about each of them (section 18, SA-142): synthetic text, real shape.
// `e2e-command` has an alias that no name starts with, so typing it finds the command by its alias alone.
const COMMAND_DETAILS = {
  'e2e-skill-notes': { description: 'Synthetic notes skill for the e2e run. (project)', argumentHint: '' },
  'e2e-skill': { description: 'Synthetic skill for the e2e run. (project)', argumentHint: '' },
  'e2e-command': { description: 'Synthetic command that greets someone. (project)', argumentHint: '<name>', aliases: ['greet'] },
  compact: { description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>', builtin: true },
  context: { description: 'Show current context usage', argumentHint: '', builtin: true },
  clear: { description: 'Start a new session with empty context', argumentHint: '[name]', aliases: ['reset', 'new'], builtin: true },
  color: { description: 'Set the prompt bar color for this session', argumentHint: '<color|default>', builtin: true },
};

const args = process.argv.slice(2);
// Started with no --resume (and no --no-session-persistence, which is Check now below), it is a new session's first
// process (New Session, Chat Here; docs/dev/claude-stream-json.md section 15): its id is made up now, and its log is
// written only once the first message comes, before that turn's init names the session, as Claude Code does.
const newSession = !args.includes('--resume') && !args.includes('--no-session-persistence');
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
/** The session this process forks. With the original's own id there is no fork: the turn goes to its log, as in Claude Code. */
const forkOf = args.includes('--fork-session') && flag('--session-id') !== flag('--resume') ? flag('--resume') : undefined;
const sessionId = newSession ? randomUUID() : forkOf ? (flag('--session-id') ?? randomUUID()) : args[args.indexOf('--resume') + 1];
/** A settings file's object, or {} when it is missing or not one. */
const readSettings = (file) => {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
};
/**
 * The folder's project settings, `.claude/settings.json` (SA-86): with no flag for them, its `permissions.defaultMode`,
 * `model` and `effortLevel` decide the mode, model and effort, as Claude Code's do. The user's settings,
 * `<CLAUDE_CONFIG_DIR>/settings.json`, decide the mode when the project's do not set one (SA-207). Only those two files
 * are read; the sandbox has no managed settings, and no scenario but the ones that write them has either file.
 */
const projectSettings = readSettings(path.join(process.cwd(), '.claude', 'settings.json'));
/**
 * The MCP prompts a chat's process lists after its skills and commands (SA-193): one per server the folder's
 * `.mcp.json` names, as Claude Code names them in `slash_commands` (`mcp__<server>__<prompt>`, doc section 18). Only a
 * scenario that writes `.mcp.json` has any. The `/` menu's probe never lists them: it starts no MCP server
 * (`--strict-mcp-config`), as Claude Code's does not. The `initialize` reply never has them either: Claude Code answers
 * it before the servers connect (SA-326). Only the `commands_changed` event that follows it carries a description,
 * under the display name `<server>:<prompt> (MCP)` (`display`). A server's prompt is `summarize`, or, when its entry
 * has an `e2ePrompts` list (the stand-in's own key), each name in it, kept as it is, `/` included (SA-403).
 */
const MCP_PROMPTS = args.includes('--strict-mcp-config')
  ? []
  : Object.entries(readSettings(path.join(process.cwd(), '.mcp.json')).mcpServers ?? {}).flatMap(([server, entry]) =>
      (Array.isArray(entry?.e2ePrompts) ? entry.e2ePrompts : ['summarize']).map((prompt) => ({
        name: `mcp__${server}__${prompt}`,
        display: {
          name: `${server}:${prompt} (MCP)`,
          description: prompt === 'summarize' ? `Synthetic prompt of the ${server} MCP server` : `Synthetic prompt ${prompt} of the ${server} MCP server`,
          argumentHint: '',
        },
      })),
    );
/**
 * The `--mcp-config` the process was started with (SA-430): the agent vault server's entry, inline JSON or a file's
 * path, parsed so the `start` note shows what arrived. Noted as `{ servers, agentVault }`, or `{ error }` for a value
 * that is not JSON; none without the flag. No server is started.
 */
const MCP_CONFIG = (() => {
  const at = args.indexOf('--mcp-config');
  if (at < 0) return undefined;
  const value = args[at + 1] ?? '';
  try {
    const config = JSON.parse(value.trim().startsWith('{') ? value : readFileSync(value, 'utf8'));
    return { servers: Object.keys(config.mcpServers ?? {}), agentVault: config.mcpServers?.['agent-vault'] };
  } catch (err) {
    return { error: err.message };
  }
})();
const userSettings = readSettings(path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'settings.json'));
// A `setMode` grant (Allow for this session) changes it for the rest of the process, as Claude Code does.
let permissionMode = args.includes('--permission-mode')
  ? args[args.indexOf('--permission-mode') + 1]
  : projectSettings.permissions?.defaultMode || userSettings.permissions?.defaultMode || 'default';
/**
 * The full name an alias resolves to, as Claude Code resolves `sonnet` to `claude-sonnet-…` (doc section 16): a stand-in
 * name per family, and a name with `unknown` in it is refused, as Claude Code refuses a model it does not have.
 */
const resolveModel = (m) => (/^(opus|sonnet|haiku|fable)$/.test(m) ? `claude-${m}-stand-in` : /unknown/.test(m) ? undefined : m);
/** The model each turn runs on: `--model` resolved, else MODEL; a `set_model` control request changes it from the next turn. */
let model = (args.includes('--model') ? resolveModel(args[args.indexOf('--model') + 1]) : projectSettings.model && resolveModel(projectSettings.model)) || MODEL;
/**
 * The effort level each turn runs at: `--effort`, else the project settings' `effortLevel`, changed by
 * apply_flag_settings; none leaves it off the records.
 */
let effort = args.includes('--effort') ? args[args.indexOf('--effort') + 1] : projectSettings.effortLevel;
/** The level `effortLevel: null` leaves a process at: the model's own default, which no settings file changes. */
const MODEL_DEFAULT_EFFORT = 'medium';
/** `Bash(<rule>)` allow rules granted for this process by Allow for this session. */
const sessionRules = new Set();
/** What a "session" request offers: Claude Code's own suggestion shapes (doc section 6a). */
const SESSION_SUGGESTIONS = [
  { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo *' }], behavior: 'allow', destination: 'localSettings' },
  { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
];
const eventsFile = process.env.SESSIONSAI_E2E_EVENTS;
/**
 * While this file is there, the login is API-billed (an API key, SA-160): get_usage says plan limits do not apply and
 * names no subscription, as Claude Code's reply for such a login does (doc section 11). Otherwise it is a subscription.
 */
const apiBilled = () => existsSync(path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'e2e-api-billing'));
/** An API-billed login's get_usage reply. A subscription's setup-token gets the same: the account tells them apart. */
const API_USAGE = { session: { total_cost_usd: 0 }, subscription_type: null, rate_limits_available: false, rate_limits: null, behaviors: null };
/** What `initialize` says about an API-key login (doc section 11): the key in use, and where it comes from. */
const API_ACCOUNT = { tokenSource: 'none', apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' };
/** What `initialize` says about the subscription login the stand-in otherwise is. */
const PLAN_ACCOUNT = { subscriptionType: 'Claude Stand-in', apiProvider: 'firstParty' };
/**
 * While <CLAUDE_CONFIG_DIR>/e2e-extra-usage holds `on` or `off`, a plan's get_usage reply also carries the paid extra
 * usage blocks, `extra_usage` and `spend` (SA-161), in a real Pro reply's shape (doc section 11) with synthetic values:
 * on, $12.50 of a $50.00 monthly limit (25%); off, the same numbers with `is_enabled`/`enabled` false and a
 * `disabled_reason`, as a Pro plan without extra usage sends them. With no file, neither block is sent.
 */
function extraUsageBlocks() {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'e2e-extra-usage');
  const mode = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  if (mode !== 'on' && mode !== 'off') return {};
  const on = mode === 'on';
  const reason = on ? null : 'synthetic_reason';
  const money = (amount_minor) => ({ amount_minor, currency: 'USD', exponent: 2 });
  return {
    extra_usage: { is_enabled: on, monthly_limit: 5000, used_credits: 1250, utilization: 25, currency: 'USD', decimal_places: 2, disabled_reason: reason, user_disabled: false, spend_limit_reached: false, credits_can_pay: 'synthetic', credits_ever_enabled: true, daily: null, weekly: null },
    spend: { used: money(1250), limit: money(5000), percent: 25, severity: 'normal', enabled: on, disabled_reason: reason, cap: { money: null, credits: { amount_minor: 0, exponent: 2 } }, balance: null, auto_reload: null, disclaimer: 'Synthetic note. [Learn more](https://example.com/synthetic)', can_purchase_credits: false, can_toggle: on },
  };
}

/**
 * While <CLAUDE_CONFIG_DIR>/e2e-model-scoped holds `on`, a plan's get_usage reply also carries one per-model weekly
 * limit (SA-162), as Claude Code 2.1.337 builds it: `model_scoped` with "Stand-in Opus" at 37%, resetting in 3 days, and
 * the usage endpoint's `limits[]` it comes from, which also repeats the 5-hour and weekly windows. `none` sends an empty
 * `model_scoped` (the endpoint listed none), which takes a stored one off the line. With no file, neither field is sent.
 */
function modelScopedBlocks(fivePct, weekPct) {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'e2e-model-scoped');
  const mode = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  if (mode === 'none') return { limits: [], model_scoped: [] };
  if (mode !== 'on') return {};
  const resets = new Date(Date.now() + 3 * 86_400_000).toISOString();
  return {
    limits: [
      { kind: 'session', group: 'session', percent: fivePct, severity: 'normal', resets_at: null, scope: null, is_active: true },
      { kind: 'weekly_all', group: 'weekly', percent: weekPct, severity: 'normal', resets_at: null, scope: null, is_active: true },
      { kind: 'weekly_scoped', group: 'weekly', percent: 37, severity: 'normal', resets_at: resets, scope: { model: { display_name: 'Stand-in Opus' } }, is_active: true },
    ],
    model_scoped: [{ display_name: 'Stand-in Opus', utilization: 37, resets_at: resets }],
  };
}

function note(event, extra = {}) {
  if (eventsFile) {
    appendFileSync(eventsFile, JSON.stringify({ t: Date.now(), pid: process.pid, session: sessionId, event, ...extra }) + '\n');
  }
}

/** The session's log: <CLAUDE_CONFIG_DIR>/projects/<any folder>/<id>.jsonl. */
function findLog(id = sessionId) {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'projects');
  for (const dir of existsSync(projects) ? readdirSync(projects) : []) {
    const file = path.join(projects, dir, `${id}.jsonl`);
    if (existsSync(file)) {
      return file;
    }
  }
  return undefined;
}

// A short check (Check now, the `/` menu's probe) asks get_settings after its answer, to learn whether an apiKeyHelper is
// set and may still run (SA-842). None is, so it closes stdin at once. No event is recorded for it.
const noKeyHelper = (request_id) => JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response: { effective: {}, sources: [] } } }) + '\n';

// "Check now" on the Plan usage line starts claude with no session (no --resume, --no-session-persistence) just to
// ask get_usage (docs/dev/claude-stream-json.md section 11). This mode answers that with fixed figures, 23% of the
// 5-hour window and 64% of the weekly one, and exits when stdin closes. Its events carry no session id.
// The `/` menu's probe (SA-187) starts it the same way, but in the session's own folder and without
// `--setting-sources`: it only answers `initialize` (and get_settings, as above), with the same commands and details a chat's process lists,
// and writes nothing. Its events are `commands-probe-start` (args, cwd), `commands-probe-initialize` and
// `commands-probe-exit`, with no session id. While <CLAUDE_CONFIG_DIR>/e2e-commands-probe-fail exists, it writes a line
// to stderr and exits with code 1 before answering, as a Claude Code that cannot start does.
// A skill folder in the folder's `.claude/skills` that SLASH_COMMANDS does not name (one a scenario added, SA-193) is
// listed too, first, with its SKILL.md description marked ` (project)`, as Claude Code lists a project's own skills.
// The plugins in <CLAUDE_CONFIG_DIR>/plugins/installed_plugins.json (one a scenario installed, SA-191) are listed after
// them: each skill folder as `<plugin>:<skill>` with the plugin's name in brackets ahead of its description and an alias
// without the prefix, and each `commands/<name>.md` as `<plugin>:<name>`, as Claude Code 2.1.337 lists them. Each
// folder in <CLAUDE_CONFIG_DIR>/skills/synced/<account>/ (a skill claude.ai syncs, SA-319) comes before the plugins,
// under its bare name with an `anthropic-skills:<name>` alias. The probe is the only mode that lists them.
if (!args.includes('--resume') && args.includes('--no-session-persistence') && args.includes('-p') && !args.includes('--setting-sources')) {
  const record = (event, extra = {}) => {
    if (eventsFile) appendFileSync(eventsFile, JSON.stringify({ t: Date.now(), pid: process.pid, event, ...extra }) + '\n');
  };
  const folderSkills = () => {
    const dir = path.join(process.cwd(), '.claude', 'skills');
    const names = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
    return names
      .filter((name) => !SLASH_COMMANDS.includes(name))
      .map((name) => {
        let text = '';
        try {
          text = readFileSync(path.join(dir, name, 'SKILL.md'), 'utf8');
        } catch {
          // No SKILL.md: the name alone.
        }
        const description = /^description:\s*(.+)$/m.exec(text)?.[1].trim() || 'Synthetic skill.';
        return { name, description: `${description} (project)`, argumentHint: '' };
      });
  };
  const pluginCommands = () => {
    const installed = readSettings(path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'plugins', 'installed_plugins.json')).plugins ?? {};
    const out = [];
    for (const [key, installs] of Object.entries(installed)) {
      for (const { installPath } of Array.isArray(installs) ? installs : []) {
        const name = readSettings(path.join(installPath ?? '', '.claude-plugin', 'plugin.json')).name || key.split('@')[0];
        const list = (dir) => (existsSync(path.join(installPath, dir)) ? readdirSync(path.join(installPath, dir)) : []);
        for (const skill of list('skills')) {
          out.push({ name: `${name}:${skill}`, description: `(${name}) Synthetic plugin skill for the e2e run.`, argumentHint: '', aliases: [skill] });
        }
        for (const cmd of list('commands').filter((f) => f.endsWith('.md'))) {
          out.push({ name: `${name}:${cmd.slice(0, -3)}`, description: `(${name}) Synthetic plugin command for the e2e run.`, argumentHint: '' });
        }
      }
    }
    return out;
  };
  // The skills claude.ai syncs (SA-319), in <CLAUDE_CONFIG_DIR>/skills/synced/<account>/<skill> (dot folders are
  // Claude Code's own): each under its bare name with an `anthropic-skills:` alias, as Claude Code 2.1.337 lists them.
  const syncedSkills = () => {
    const root = path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'skills', 'synced');
    const dirs = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name) : []);
    return dirs(root).flatMap((account) =>
      dirs(path.join(root, account)).map((skill) => ({
        name: skill,
        description: 'Synthetic synced skill for the e2e run.',
        argumentHint: '',
        aliases: [`anthropic-skills:${skill}`],
        descriptionEnding: ' (claude.ai sync)',
      })),
    );
  };
  record('commands-probe-start', { args, cwd: process.cwd() });
  if (existsSync(path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'e2e-commands-probe-fail'))) {
    process.stderr.write('Error: the stand-in cannot start in this folder (e2e-commands-probe-fail)\n');
    record('commands-probe-exit', { code: 1 });
    process.exit(1);
  }
  let pending = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    pending += chunk;
    let nl;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
        record('commands-probe-initialize');
        const commands = [...folderSkills(), ...syncedSkills(), ...pluginCommands(), ...SLASH_COMMANDS.map((name) => ({ name, ...COMMAND_DETAILS[name] }))];
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands, agents: [], models: [], claude_code_version: VERSION } } }) + '\n');
      } else if (msg.type === 'control_request' && msg.request?.subtype === 'get_settings') {
        process.stdout.write(noKeyHelper(msg.request_id));
      } else {
        // Anything else would be a turn, which the probe never sends.
        record('commands-probe-unexpected', { type: msg.type });
      }
    }
  });
  process.stdin.on('end', () => {
    record('commands-probe-exit', { code: 0 });
    process.exit(0);
  });
  await new Promise(() => {});
}

// The chat bar's defaults probe (SA-266) starts it with `--setting-sources user` and every hook off, as Check
// now does, so the folder tells them apart: `sessionsai-usage-*` is Check now's. The probe only answers get_settings,
// with an `applied` block in Claude Code's shape, the model `--model` resolves to (else MODEL) and MODEL_DEFAULT_EFFORT, the model's own default, whatever the user's top-level effortLevel says, as
// Claude Code does for a current model (SA-235). It writes nothing. Its events are `defaults-probe-start` (args, cwd),
// `defaults-probe-asked` and `defaults-probe-exit`, with no session id. While <CLAUDE_CONFIG_DIR>/e2e-defaults-probe-fail
// exists, it writes a line to stderr and exits with code 1 before answering, as a Claude Code that cannot start does.
// Its `sources` list has a `policySettings` entry (SA-192) when managed settings apply, as Claude Code's does: the
// object in <CLAUDE_CONFIG_DIR>/e2e-policy-settings.json, which stands for a source the extension cannot read itself (the
// Windows registry, the macOS plist, server-managed settings) and so wins first, as Claude Code's first-wins ranking
// has it; else the sandbox's managed folder (SESSIONSAI_E2E_MANAGED_SETTINGS): its managed-settings.json, then each
// managed-settings.d/*.json not starting with a dot, in name order, a later file's value replacing an earlier one's.
if (!args.includes('--resume') && args.includes('--no-session-persistence') && args.includes('-p') && args[args.indexOf('--setting-sources') + 1] === 'user' && !path.basename(process.cwd()).startsWith('sessionsai-usage-')) {
  const record = (event, extra = {}) => {
    if (eventsFile) appendFileSync(eventsFile, JSON.stringify({ t: Date.now(), pid: process.pid, event, ...extra }) + '\n');
  };
  record('defaults-probe-start', { args, cwd: process.cwd() });
  if (existsSync(path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'e2e-defaults-probe-fail'))) {
    process.stderr.write('Error: the stand-in cannot start (e2e-defaults-probe-fail)\n');
    record('defaults-probe-exit', { code: 1 });
    process.exit(1);
  }
  const probeModel = (args.includes('--model') ? resolveModel(args[args.indexOf('--model') + 1]) : undefined) || MODEL;
  /** A JSON object file's object, or undefined. */
  const readObject = (file) => {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8'));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };
  /** The managed settings this stand-in applies, as described above; undefined for none. */
  const standInPolicy = () => {
    const high = readObject(path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'e2e-policy-settings.json'));
    if (high) {
      return high;
    }
    const dir = process.env.SESSIONSAI_E2E_MANAGED_SETTINGS;
    if (!dir) {
      return undefined;
    }
    const dropIns = path.join(dir, 'managed-settings.d');
    const names = existsSync(dropIns) ? readdirSync(dropIns).filter((f) => !f.startsWith('.') && f.toLowerCase().endsWith('.json')).sort() : [];
    const layers = [path.join(dir, 'managed-settings.json'), ...names.map((f) => path.join(dropIns, f))].map(readObject).filter(Boolean);
    return layers.length ? Object.assign({}, ...layers) : undefined;
  };
  let pending = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    pending += chunk;
    let nl;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'get_settings') {
        record('defaults-probe-asked', { model: probeModel });
        const applied = { model: probeModel, effort: MODEL_DEFAULT_EFFORT, advisor: null, apiProvider: 'firstParty' };
        const policy = standInPolicy();
        const sources = policy ? [{ source: 'policySettings', settings: policy }] : [];
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { effective: {}, sources, applied } } }) + '\n');
      } else {
        // Anything else would be a turn, which the probe never sends.
        record('defaults-probe-unexpected', { type: msg.type });
      }
    }
  });
  process.stdin.on('end', () => {
    record('defaults-probe-exit', { code: 0 });
    process.exit(0);
  });
  await new Promise(() => {});
}

if (!args.includes('--resume') && args.includes('--no-session-persistence') && args.includes('-p')) {
  const record = (event, extra = {}) => {
    if (eventsFile) appendFileSync(eventsFile, JSON.stringify({ t: Date.now(), pid: process.pid, event, ...extra }) + '\n');
  };
  record('usage-check-start', { args, cwd: process.cwd() });
  const reset = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  let pending = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    pending += chunk;
    let nl;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
        // Sent with get_usage, for the login's account (SA-160).
        const api = apiBilled();
        record('usage-check-initialize', { billing: api ? 'api' : 'plan' });
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [], account: api ? API_ACCOUNT : PLAN_ACCOUNT } } }) + '\n');
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'get_settings') {
        process.stdout.write(noKeyHelper(msg.request_id));
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'get_usage') {
        const api = apiBilled();
        record('usage-check-asked', { billing: api ? 'api' : 'plan' });
        const window = (utilization, resets_at) => ({ utilization, resets_at, limit_dollars: null, used_dollars: null });
        process.stdout.write(
          JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: msg.request_id,
              response: api
                ? API_USAGE
                : { session: { total_cost_usd: 0 }, subscription_type: 'stand-in', rate_limits_available: true, rate_limits: { five_hour: window(23, reset(2)), seven_day: window(64, reset(50)), seven_day_opus: null, ...extraUsageBlocks(), ...modelScopedBlocks(23, 64) }, behaviors: null },
            },
          }) + '\n',
        );
      }
    }
  });
  process.stdin.on('end', () => {
    record('usage-check-exit');
    process.exit(0);
  });
  // The session stand-in below never runs: this module's evaluation waits here until the process exits.
  await new Promise(() => {});
}

/** A new session's log: <CLAUDE_CONFIG_DIR>/projects/<the folder, every other character a dash>/<id>.jsonl. */
const newLog = () => path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
const logFile = newSession || forkOf ? newLog() : findLog();
/** Says why it can't go on, as Claude Code does, on stderr and, `asResult`, as an error result with no init; then exits with 1. */
async function refuse(event, why, asResult) {
  note(event, { why });
  if (asResult) {
    const result = { type: 'result', subtype: 'error_during_execution', duration_ms: 0, is_error: true, num_turns: 0, stop_reason: null, session_id: sessionId, errors: [why], result_index: 0 };
    await new Promise((r) => process.stdout.write(JSON.stringify(result) + '\n', r));
  }
  await new Promise((r) => process.stderr.write(`${why}\n`, r));
  process.exit(1);
}
if (sessionId && args.includes('-p') && !logFile) await refuse('resume-refused', `No conversation found with session ID: ${sessionId}`, true);
if (!sessionId || !args.includes('-p')) {
  process.stderr.write('stand-in claude: no session id, or not started with -p\n');
  note('refused', { args });
  process.exit(1);
}

/** The uuid the conversation in these log lines goes on from. */
function leafOf(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const r = JSON.parse(lines[i]);
      // A rewind's marker after the last record: the conversation goes on from the entry it kept, as Claude Code's does.
      if (r.type === 'last-prompt' && r.rewound === true) return typeof r.leafUuid === 'string' ? r.leafUuid : null;
      if (r.uuid) return r.uuid;
    } catch {
      // A torn line: keep looking.
    }
  }
  return null;
}

/** What a fork copies of the original: the records its conversation goes through, up to the point given, in the log's order. */
const forkCopy = await (async () => {
  if (!forkOf) return undefined;
  if (findLog()) return refuse('fork-refused', `Error: Session ID ${sessionId} is already in use.`, false);
  const original = findLog(forkOf);
  if (!original) return refuse('fork-refused', `No conversation found with session ID: ${forkOf}`, true);
  const lines = readFileSync(original, 'utf8').split('\n').filter((l) => l.trim());
  const byId = new Map();
  for (const line of lines) {
    try {
      const r = JSON.parse(line);
      if (r.uuid && !r.isSidechain) byId.set(r.uuid, r);
    } catch {
      // A torn line: not copied.
    }
  }
  const onChain = new Set();
  for (let id = leafOf(lines); id && !onChain.has(id); id = byId.get(id)?.parentUuid ?? byId.get(id)?.logicalParentUuid) onChain.add(id);
  const at = flag('--resume-session-at');
  if (at !== undefined && !onChain.has(at)) return refuse('fork-refused', `No message found with message.uuid of: ${at}`, true);
  for (let id = at === undefined ? undefined : leafOf(lines); id && id !== at; id = byId.get(id)?.parentUuid ?? byId.get(id)?.logicalParentUuid) onChain.delete(id);
  return { at, records: [...byId.values()].filter((r) => onChain.has(r.uuid)).map((r) => ({ ...r, sessionId })) };
})();

/** `--name` (Continue in New Session into Chat here, SA-353): the name a new session or a fork starts with. */
const sessionName = (newSession || forkOf) && args.includes('--name') ? args[args.indexOf('--name') + 1] : undefined;

/**
 * A new session's log is created by its first message (ensureLog), as Claude Code creates it. Started with `--name`,
 * its first records are the name, as a custom-title and an agent-name, as Claude Code 2.1.339 writes them in print
 * mode (docs/dev/claude-stream-json.md section 15a). A later process resumes it with no `--name`, and writes none.
 */
function ensureLog() {
  if ((newSession || forkOf) && !existsSync(logFile)) {
    mkdirSync(path.dirname(logFile), { recursive: true });
    if (sessionName) {
      appendFileSync(logFile, JSON.stringify({ type: 'custom-title', customTitle: sessionName, sessionId }) + '\n');
      appendFileSync(logFile, JSON.stringify({ type: 'agent-name', agentName: sessionName, sessionId }) + '\n');
      note('named', { name: sessionName });
    }
    appendFileSync(logFile, JSON.stringify({ type: 'session-owner', sessionId }) + '\n');
    note('log-created', { file: logFile });
    if (forkCopy) {
      const { at, records } = forkCopy;
      const lines = [{ type: 'derived-from', v: 1, sessionId, sessions: [{ type: 'claude_code_session', id: forkOf, via: 'fork' }] }, ...records];
      appendFileSync(logFile, lines.map((r) => JSON.stringify(r) + '\n').join(''));
      lastUuid = records.at(-1)?.uuid ?? null;
      note('forked', { original: forkOf, ...(at === undefined ? {} : { at }), records: records.length });
    }
  }
}

let lastUuid = existsSync(logFile) ? leafOf(readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim())) : null;
const cwd = process.cwd();

// A session whose log says "no auto mode" plays a Claude Code that does not offer auto (an older version, or an account
// without it): started with --permission-mode auto, it runs in default, and its init says so.
if (permissionMode === 'auto' && existsSync(logFile) && readFileSync(logFile, 'utf8').includes('no auto mode')) {
  permissionMode = 'default';
  note('mode-refused', { asked: 'auto' });
}

const out = (ev) => process.stdout.write(JSON.stringify(ev) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

/** How Claude Code logs and replays a message that starts with `/name` (doc section 1): no args tag when there are none. */
const commandTags = (name, args) =>
  `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>` + (args ? `\n<command-args>${args}</command-args>` : '');

/** Appends one record to the session log, parented on the last one, and returns its uuid. */
function logRecord(rec) {
  const uuid = randomUUID();
  const full = {
    parentUuid: lastUuid,
    isSidechain: false,
    ...rec,
    uuid,
    timestamp: now(),
    userType: 'external',
    entrypoint: 'sdk-cli',
    cwd,
    sessionId,
    version: VERSION,
  };
  appendFileSync(logFile, JSON.stringify(full) + '\n');
  lastUuid = uuid;
  return uuid;
}

// ---------- rewind (SA-324, docs/dev/rewind-and-checkpoints.md) ----------
//
// Started with CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1 (as Chat here starts it), each prompt is a checkpoint: before
// a turn's first change to a file, the file as it was is kept under <CLAUDE_CONFIG_DIR>/file-history/<session>/ (one
// index file, not Claude Code's own layout), and the log gets the prompt's `file-history-snapshot` record. So a later
// process can rewind it too. rewind_files puts back every file changed at or after a prompt as it was just before it
// (a file the turns created is deleted); with dry_run it only lists them, with line counts. Without the variable it
// answers "File rewinding is not enabled."; for a prompt with no checkpoint, "No file checkpoint found for this message."
// rewind_conversation cuts the conversation at a prompt: the next records are parented on the prompt's parent, and the
// log gets the `last-prompt` record with `rewound: true` and `cutUuid`. As Claude Code 2.1.337 does, it refuses while a
// turn runs, and refuses a prompt this process did not send ("stale target") unless the request names the latest prompt
// the client has seen (`last_seen_user_message_uuid`). As 2.1.340 does, a `last_seen` that is not the latest prompt,
// command or prompt taken in mid-turn is refused ("unseen later turn"), in this process too (SA-332). A prompt taken in
// mid-turn can be the target, by its `source_uuid`, cut at its attachment (SA-408); it has no file checkpoint. Noted as
// `rewind-files` and `rewind-conversation`.

// Read as Claude Code 2.1.337 reads its boolean variables: "1", "true", "yes" or "on", trimmed, in any case. The Agent
// SDK itself sets it to "true", and Chat here keeps a value the user already set, so `true` must count as on (SA-347).
const checkpoints = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING ?? '').trim().toLowerCase(),
);
const historyFile = path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'file-history', String(sessionId), 'stand-in-checkpoints.json');
/** The prompt of the running turn, while checkpointing: its changes are kept under it. */
let checkpointPrompt;
/** Prompts this process sent, which rewind_conversation takes without `last_seen_user_message_uuid`. */
const ownPrompts = new Set();

/** The checkpoints, oldest prompt first: `{ prompt, files: { path: text before, or null when it did not exist } }`. */
function readCheckpoints() {
  try {
    const list = JSON.parse(readFileSync(historyFile, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writeCheckpoints(list) {
  mkdirSync(path.dirname(historyFile), { recursive: true });
  writeFileSync(historyFile, JSON.stringify(list));
}

/** A prompt was logged: with checkpointing on it gets a checkpoint, and its snapshot record. */
function checkpointAt(promptUuid) {
  ownPrompts.add(promptUuid);
  if (!checkpoints) return;
  checkpointPrompt = promptUuid;
  writeCheckpoints([...readCheckpoints(), { prompt: promptUuid, files: {} }]);
  appendFileSync(logFile, JSON.stringify({ type: 'file-history-snapshot', messageId: promptUuid, snapshot: { messageId: promptUuid, trackedFileBackups: {}, timestamp: now() }, isSnapshotUpdate: false }) + '\n');
}

/** The running turn is about to change `file`: kept as it is now, once per turn. */
function keepBefore(file) {
  if (!checkpoints || !checkpointPrompt) return;
  const list = readCheckpoints();
  const at = list.find((c) => c.prompt === checkpointPrompt);
  if (!at || file in at.files) return;
  at.files[file] = existsSync(file) ? readFileSync(file, 'utf8') : null;
  writeCheckpoints(list);
}

/** How many lines `after` has that `before` lacks, and the other way round, by count of each line. */
function lineCounts(before, after) {
  const count = (text) => {
    const m = new Map();
    for (const l of (text ?? '').split('\n').filter((x) => x !== '')) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const b = count(before);
  const a = count(after);
  let insertions = 0;
  let deletions = 0;
  for (const [l, n] of b) insertions += Math.max(0, n - (a.get(l) ?? 0));
  for (const [l, n] of a) deletions += Math.max(0, n - (b.get(l) ?? 0));
  return { insertions, deletions };
}

function rewindFiles(requestId, target, dryRun) {
  const reply = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  const fail = (error) => {
    note('rewind-files', { target, dryRun, canRewind: false, error });
    if (dryRun) reply({ canRewind: false, error });
    else out({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error } });
  };
  if (!checkpoints) return fail('File rewinding is not enabled.');
  const list = readCheckpoints();
  const from = list.findIndex((c) => c.prompt === target);
  if (from < 0) return fail('No file checkpoint found for this message.');
  // Each file as it was before the earliest checkpoint at or after the target that kept it: unchanged until then.
  const before = new Map();
  for (const c of list.slice(from)) {
    for (const [file, text] of Object.entries(c.files)) if (!before.has(file)) before.set(file, text);
  }
  const changed = [...before].filter(([file, text]) => (existsSync(file) ? readFileSync(file, 'utf8') : null) !== text);
  let insertions = 0;
  let deletions = 0;
  for (const [file, text] of changed) {
    const c = lineCounts(text, existsSync(file) ? readFileSync(file, 'utf8') : null);
    insertions += c.insertions;
    deletions += c.deletions;
  }
  note('rewind-files', { target, dryRun, canRewind: true, files: changed.map(([f]) => path.basename(f)) });
  if (dryRun) return reply({ canRewind: true, filesChanged: changed.map(([f]) => f), insertions, deletions });
  for (const [file, text] of changed) {
    if (text === null) rmSync(file, { force: true });
    else writeFileSync(file, text);
  }
  reply({ canRewind: true, skippedLinks: 0 });
}

/** A typed prompt's text, or undefined for any other record (a tool result, a meta record). */
function promptOf(r) {
  if (r?.type !== 'user' || r.isMeta || r.isSidechain) return undefined;
  const c = r.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c) || c.some((b) => b?.type === 'tool_result')) return undefined;
  return c.map((b) => (b?.type === 'text' ? b.text : '')).join('');
}

/** Text Claude Code logs as a user record that the user did not type: not a prompt the client is shown. */
const NOT_TYPED = /^(<local-command-|<bash-|<task-notification>|<cross-session-message|<agent-message|\[Request interrupted by user|Caveat: The messages below)/;

/**
 * The id Claude Code 2.1.340 wants as `last_seen_user_message_uuid`: the latest prompt or command on the live chain
 * (walked back from the leaf, so a rewound-away one does not count), or, when a prompt typed mid-turn was taken into the
 * running turn after it, that `queued_command`'s `source_uuid` (docs/dev/rewind-and-checkpoints.md section 7).
 * Undefined when the chain holds neither.
 */
/** A record's `queued_command` attachment when it is a line the user typed mid-turn (not a peer's or a hand-back). */
function humanQueued(r) {
  const a = r?.type === 'attachment' ? r.attachment : undefined;
  return a?.type === 'queued_command' && !a.isMeta && (a.origin == null || a.origin.kind === 'human') && typeof a.source_uuid === 'string' ? a : undefined;
}

/** A queued line's text: its `prompt`, a string or a block list. */
function queuedText(prompt) {
  if (typeof prompt === 'string') return prompt;
  return Array.isArray(prompt) ? prompt.map((b) => (b?.type === 'text' ? b.text : '')).join('') : '';
}

function latestSeen(records) {
  const byUuid = new Map(records.filter((r) => typeof r?.uuid === 'string').map((r) => [r.uuid, r]));
  const visited = new Set();
  for (let r = byUuid.get(lastUuid); r && !visited.has(r.uuid); r = byUuid.get(r.parentUuid)) {
    visited.add(r.uuid);
    const a = humanQueued(r);
    if (a) {
      return a.source_uuid;
    }
    const text = promptOf(r);
    if (text !== undefined && !NOT_TYPED.test(text.trim())) return r.uuid;
  }
  return undefined;
}

function rewindConversation(requestId, target, lastSeen) {
  const reply = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  const refuse = (reason, error) => {
    note('rewind-conversation', { target, lastSeen: lastSeen ?? null, rewound: false, reason });
    reply({ rewound: false, prefillText: null, precedingAssistantUuid: null, error, reason });
  };
  if (busy || turn) return refuse('turn_running', 'turn running');
  // A turn waiting to start (a stopped agent's, a report's) refuses it too, as Claude Code 2.1.340 does (SA-421).
  if (queue.length) return refuse('commands_queued', 'commands queued');
  const records = readFileSync(logFile, 'utf8')
    .split('\n')
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  let at = records.findIndex((r) => r.uuid === target && promptOf(r) !== undefined);
  // A prompt taken into a running turn is named by its `queued_command`'s `source_uuid`, and the cut is at that
  // attachment record, as Claude Code 2.1.340 does it (SA-408, docs/dev/rewind-and-checkpoints.md section 7).
  if (at < 0) at = records.findIndex((r) => typeof r.uuid === 'string' && humanQueued(r)?.source_uuid === target);
  if (at < 0) return refuse('target_not_found', 'target not found');
  if (!ownPrompts.has(target) && typeof lastSeen !== 'string') return refuse('stale_target', 'stale target');
  // A `last_seen` that is not the latest prompt is refused in this process too (Claude Code 2.1.340, SA-332).
  if (typeof lastSeen === 'string') {
    const latest = latestSeen(records);
    if (latest !== undefined && latest !== lastSeen) {
      note('rewind-latest', { latest });
      return refuse('unseen_later_turn', 'unseen later turn');
    }
  }
  const cut = records[at];
  const queued = humanQueued(cut);
  const removed = records
    .slice(at)
    .flatMap((r) => (promptOf(r) !== undefined && r.uuid ? [r.uuid] : humanQueued(r) && r.uuid ? [r.uuid, humanQueued(r).source_uuid] : []));
  const prefillText = queued ? queuedText(queued.prompt) : promptOf(cut);
  lastUuid = cut.parentUuid ?? null;
  // The marker's cutUuid is the cut record's own uuid: for a mid-turn prompt, the attachment's, not the source_uuid.
  appendFileSync(logFile, JSON.stringify({ type: 'last-prompt', lastPrompt: prefillText, leafUuid: lastUuid, explicit: true, rewound: true, cutUuid: cut.uuid, sessionId }) + '\n');
  note('rewind-conversation', { target, lastSeen: lastSeen ?? null, rewound: true, removed: removed.length, midTurn: !!queued, cutUuid: cut.uuid });
  // Background agents launched in the cut turns are stopped, as Claude Code 2.1.340 stops them (SA-421): their task
  // events, their own log as a stopped run's, and nothing in the main log, no turn. Background shells launched there,
  // and anything launched before the target, run on.
  for (const r of records.slice(at)) {
    const agentId = r.type === 'user' && r.toolUseResult?.status === 'async_launched' ? r.toolUseResult.agentId : undefined;
    const stop = agentId ? stoppable.get(agentId) : undefined;
    if (!stop) continue;
    stoppable.delete(agentId);
    out({ type: 'system', subtype: 'task_updated', task_id: agentId, patch: { status: 'killed' }, uuid: randomUUID(), session_id: sessionId });
    out({ type: 'system', subtype: 'task_notification', task_id: agentId, status: 'stopped', summary: 'Agent was stopped', uuid: randomUUID(), session_id: sessionId });
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [...shells].map(([id, s]) => ({ task_id: id, task_type: 'local_bash', description: s.description })), uuid: randomUUID(), session_id: sessionId });
    note('rewind-stopped-agent', { agentId });
    stop(true);
  }
  reply({ rewound: true, targetMessageUuid: target, prefillText, precedingAssistantUuid: lastUuid, removedUserMessageUuids: removed, firstRemovedUuids: [target], lastKeptUuids: lastUuid ? [lastUuid] : [] });
}

function assistantMessage(id, content, stopReason) {
  return { model, id, type: 'message', role: 'assistant', content, stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 20 } };
}

/** Logs a finished assistant block and emits its `assistant` event with the same uuid. */
function finishBlock(messageId, block, stopReason) {
  const message = assistantMessage(messageId, [block], stopReason);
  const uuid = logRecord({ type: 'assistant', message, requestId: `req_${messageId}`, ...(effort ? { effort } : {}) });
  out({ type: 'assistant', message, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now() });
}

function stream(event, messageId) {
  out({ type: 'stream_event', event, session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), api_message_id: messageId });
}

/** How long the remote side takes to answer a permission request before it is withdrawn here. */
const REMOTE_ANSWER_MS = 700;
/** Remote Control is on for this process. */
let remoteOn = false;
/** Requests withdrawn by control_cancel_request: an answer to one afterwards is a bug the scenario looks for. */
const cancelled = new Set();
/** The bridge session id, the same each time it is turned on in this session, as Claude Code reuses it. */
const bridgeSessionId = `cse_e2e_${String(sessionId ?? '').slice(-6)}`;

/** A remote_control control request: Claude Code's events and reply (doc section 10), with a synthetic link. */
function remoteControl(requestId, enabled) {
  note('remote-control', { enabled });
  if (enabled) {
    out({ type: 'system', subtype: 'bridge_state', state: 'ready', uuid: randomUUID(), session_id: sessionId });
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [], uuid: randomUUID(), session_id: sessionId });
    appendFileSync(logFile, JSON.stringify({ type: 'bridge-session', sessionId, bridgeSessionId, lastSequenceNum: 0, ownerAccountUuid: randomUUID(), ownerOrganizationUuid: randomUUID() }) + '\n');
    remoteOn = true;
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: { session_url: `https://example.invalid/e2e/remote/${sessionId}`, connect_url: `https://example.invalid/e2e/connect/${sessionId}`, environment_id: '', bridge_epoch: 1, bridge_session_id: bridgeSessionId },
      },
    });
    out({ type: 'system', subtype: 'bridge_state', state: 'connected', bridge_epoch: 1, uuid: randomUUID(), session_id: sessionId });
  } else {
    if (remoteOn) {
      appendFileSync(logFile, JSON.stringify({ type: 'bridge-session', sessionId, bridgeSessionId: '', lastSequenceNum: 0 }) + '\n');
    }
    remoteOn = false;
    out({ type: 'control_response', response: { subtype: 'success', request_id: requestId } });
  }
}

let turnSeq = 0;
/** The running turn's interrupt flag and the permission answer it waits for. */
let turn;

/** The plan's usage as the last rate_limit_event gave it: fractions, and resets in Unix seconds. */
let usage;
let limitTurns = 0;

/** A "limits" turn's rate_limit_event, in Claude Code's shape, with synthetic figures. */
function rateLimitEvent() {
  limitTurns++;
  const reset = Math.floor(Date.now() / 1000) + 3 * 3600;
  usage = { five: limitTurns === 1 ? 0.42 : 0.86, fiveReset: reset, week: 0.12, weekReset: reset + 4 * 86400 };
  out({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      resetsAt: usage.fiveReset,
      rateLimitType: 'five_hour',
      isUsingOverage: false,
      unifiedWindows: {
        five_hour: { utilization: usage.five, resetsAt: usage.fiveReset, status: 'allowed' },
        seven_day: { utilization: usage.week, resetsAt: usage.weekReset, status: 'allowed' },
      },
    },
    uuid: randomUUID(),
    session_id: sessionId,
  });
  note('rate-limit-event', { five: usage.five });
}

/** A get_usage control request: the reply's shape, with percentages and ISO resets (doc section 11). */
function usageReply(requestId) {
  const api = apiBilled();
  note('usage-asked', { billing: api ? 'api' : 'plan' });
  const window = (used, reset) => ({ utilization: Math.round(used * 100), resets_at: new Date(reset * 1000).toISOString(), limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null });
  out({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      // A subscription with no figures yet says it has none (a simplification: the real CLI has them from the start),
      // but names its plan, so the extension does not take it for an API-billed login.
      response: api
        ? API_USAGE
        : {
            session: { total_cost_usd: 0 },
            subscription_type: 'stand-in',
            rate_limits_available: !!usage,
            rate_limits: usage
              ? { five_hour: window(usage.five, usage.fiveReset), seven_day: window(usage.week, usage.weekReset), seven_day_opus: null, ...extraUsageBlocks(), ...modelScopedBlocks(Math.round(usage.five * 100), Math.round(usage.week * 100)) }
              : null,
            behaviors: null,
          },
    },
  });
}

function result(started, ok) {
  const durationMs = Date.now() - started;
  out(
    ok
      ? {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          stop_reason: 'end_turn',
          terminal_reason: 'completed',
          result: 'done',
          session_id: sessionId,
          duration_ms: durationMs,
          total_cost_usd: 0.5,
          model_usage_since_last_result: { [model]: { inputTokens: 3, outputTokens: 20, costUSD: 0.0012 } },
          permission_denials: [],
        }
      : {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          num_turns: 1,
          stop_reason: null,
          terminal_reason: 'aborted_streaming',
          session_id: sessionId,
          duration_ms: durationMs,
          total_cost_usd: 0.5,
          permission_denials: [],
          errors: ['[ede_diagnostic] result_type=user last_content_type=text stop_reason=null'],
          model_usage_since_last_result: { [model]: { inputTokens: 3, outputTokens: 8, costUSD: 0.0004 } },
        },
  );
}

/**
 * Streams `lines` as one text block, one every `pace` ms; returns the text sent, and whether an interrupt cut it short.
 * With `holdAfter`, it holds after that many lines until the scenario releases it (holdUntilReleased). An interrupt
 * that comes once every line is out cuts nothing (SA-384): the turn completes, so a Stop that came too late shows as a
 * missing `turn-end` `interrupted`, not as a whole reply logged after an interrupted turn.
 */
async function streamText(messageId, index, lines, pace = LINE_MS, holdAfter = 0) {
  stream({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, messageId);
  let text = '';
  let sent = 0;
  for (const line of lines) {
    if (holdAfter && sent === holdAfter && !turn.interrupted) {
      await holdUntilReleased();
    }
    if (turn.interrupted) {
      break;
    }
    const chunk = (text ? '\n\n' : '') + line;
    text += chunk;
    sent++;
    stream({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: chunk } }, messageId);
    await sleep(pace);
  }
  return { text, cut: turn.interrupted && sent < lines.length };
}

/** How many lines a held reply streams before it holds: up to FIRST_LINE in the chat scenarios, line 2. */
const HELD_LINES = 2;
/** The longest a hold waits for its release, so a scenario that failed first leaves no process held for good. */
const HOLD_MAX_MS = 90_000;
/** The file a scenario writes to release this session's held turn; the stand-in removes it once taken. */
const releaseFile = () => path.join(process.env.CLAUDE_CONFIG_DIR ?? '', `e2e-release-${sessionId}`);

/**
 * Holds the running turn (an "until released" message, SA-384) until <CLAUDE_CONFIG_DIR>/e2e-release-<session id>
 * exists, or the turn is interrupted, which ends the hold at once. Noted as `reply-held`, then `reply-released` when the
 * file was taken (it is removed, so a later held turn waits for its own), or `hold-timed-out` after HOLD_MAX_MS.
 */
async function holdUntilReleased() {
  note('reply-held');
  const file = releaseFile();
  const until = Date.now() + HOLD_MAX_MS;
  while (!turn.interrupted) {
    if (existsSync(file)) {
      rmSync(file, { force: true });
      note('reply-released');
      return;
    }
    if (Date.now() > until) {
      note('hold-timed-out');
      return;
    }
    await sleep(50);
  }
}

function interrupted(started, messageId, partial) {
  if (partial) {
    finishBlock(messageId, { type: 'text', text: partial }, null);
  }
  const content = [{ type: 'text', text: '[Request interrupted by user]' }];
  const uuid = logRecord({ type: 'user', message: { role: 'user', content } });
  out({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now() });
  result(started, false);
  note('turn-end', { how: 'interrupted' });
}

async function slowReply(started, n, limits = false, slowly = false, held = false, quick = false) {
  const messageId = `msg_e2e_${n}a`;
  stream({ type: 'message_start', message: { id: messageId, role: 'assistant', model, content: [] } }, messageId);
  const lines = Array.from({ length: REPLY_LINES }, (_, i) => (i === REPLY_LINES - 1 ? `Line ${i + 1} of the stand-in reply. Done.` : `Line ${i + 1} of the stand-in reply.`));
  const { text, cut } = await streamText(messageId, 0, lines, slowly ? SLOW_LINE_MS : quick ? QUICK_LINE_MS : LINE_MS, held ? HELD_LINES : 0);
  if (cut) {
    return interrupted(started, messageId, text);
  }
  finishBlock(messageId, { type: 'text', text }, 'end_turn');
  stream({ type: 'content_block_stop', index: 0 }, messageId);
  stream({ type: 'message_stop' }, messageId);
  if (limits) {
    rateLimitEvent();
  }
  result(started, true);
  note('turn-end', { how: 'completed' });
}

async function permissionReply(started, n, slowly, offer, remoteAnswers) {
  const messageId = `msg_e2e_${n}a`;
  const toolUseId = `toolu_e2e_${n}`;
  const requestId = `req-e2e-${n}`;
  const input = process.env.SESSIONSAI_E2E_PERMISSION_INPUT ? JSON.parse(process.env.SESSIONSAI_E2E_PERMISSION_INPUT) : { command: 'echo stand-in', description: 'Print a word' };
  stream({ type: 'message_start', message: { id: messageId, role: 'assistant', model, content: [] } }, messageId);
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name: 'Bash', input: {} } }, messageId);
  finishBlock(messageId, { type: 'tool_use', id: toolUseId, name: 'Bash', input }, 'tool_use');
  stream({ type: 'content_block_stop', index: 0 }, messageId);
  stream({ type: 'message_stop' }, messageId);
  let response;
  if (remoteOn && remoteAnswers) {
    // The remote side answers first: Claude Code withdraws the request it sent here, and the tool runs.
    const answer = new Promise((resolve) => (turn.answer = { requestId, resolve }));
    out({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Bash', input, description: input.description, tool_use_id: toolUseId, permission_suggestions: [] } });
    note('permission-asked', { requestId });
    const timer = setTimeout(() => {
      cancelled.add(requestId);
      out({ type: 'control_cancel_request', request_id: requestId });
      note('permission-cancelled', { requestId });
      turn.answer?.resolve({ behavior: 'allow', remote: true });
    }, REMOTE_ANSWER_MS);
    response = await answer;
    clearTimeout(timer);
    turn.answer = undefined;
    if (!response) {
      return interrupted(started, messageId, '');
    }
    if (!response.remote) {
      note('permission-answered', { behavior: response.behavior, message: response.message, updatedPermissions: response.updatedPermissions });
    }
  } else if (sessionRules.has('echo *')) {
    // Granted for this process by an earlier Allow for this session: it runs without asking.
    note('permission-skipped', { rule: 'Bash(echo *)' });
    response = { behavior: 'allow' };
  } else {
    const answer = new Promise((resolve) => (turn.answer = { requestId, resolve }));
    out({
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        display_name: 'Bash',
        input,
        description: input.description,
        tool_use_id: toolUseId,
        permission_suggestions: offer ? SESSION_SUGGESTIONS : [],
      },
    });
    note('permission-asked', { requestId });
    response = await answer;
    turn.answer = undefined;
    if (!response) {
      return interrupted(started, messageId, '');
    }
    note('permission-answered', { behavior: response.behavior, message: response.message, updatedPermissions: response.updatedPermissions });
  }
  const allowed = response.behavior === 'allow';
  // Only grants scoped to the process are kept; one for a settings file would be written there, which this never does.
  for (const g of allowed && Array.isArray(response.updatedPermissions) ? response.updatedPermissions : []) {
    if (g.destination !== 'session') {
      note('settings-write', { grant: g });
    } else if (g.type === 'addRules') {
      g.rules?.forEach((r) => r.toolName === 'Bash' && sessionRules.add(r.ruleContent));
    } else if (g.type === 'setMode') {
      permissionMode = g.mode;
    }
  }
  const toolResult = allowed
    ? { type: 'tool_result', tool_use_id: toolUseId, content: 'stand-in\n', is_error: false }
    : { type: 'tool_result', tool_use_id: toolUseId, content: String(response.message ?? 'Denied.'), is_error: true };
  const uuid = logRecord({ type: 'user', message: { role: 'user', content: [toolResult] }, sourceToolAssistantUUID: lastUuid });
  out({ type: 'user', message: { role: 'user', content: [toolResult] }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now() });
  const second = `msg_e2e_${n}b`;
  stream({ type: 'message_start', message: { id: second, role: 'assistant', model, content: [] } }, second);
  const lines = allowed ? ['The command ran', 'and printed the word stand-in.'] : ['The command was declined,', 'so I am carrying on without it.'];
  if (slowly) {
    // Long enough after the answer for a scenario to act while the reply is still going.
    lines.push(...Array.from({ length: REPLY_LINES }, (_, i) => `Afterthought ${i + 1} of the stand-in reply.`));
  }
  const { text, cut } = await streamText(second, 0, lines);
  if (cut) {
    return interrupted(started, second, text);
  }
  finishBlock(second, { type: 'text', text }, 'end_turn');
  stream({ type: 'content_block_stop', index: 0 }, second);
  stream({ type: 'message_stop' }, second);
  result(started, true);
  note('turn-end', { how: 'completed' });
}

/** What an "edit file" turn's file holds before Claude's Edit, and the Edit it asks for. */
const EDIT_FILE_TEXT = 'alpha\nhelo world\nomega\n';
const EDIT_ASK = { old_string: 'helo world', new_string: 'hello world' };

/**
 * An "edit file" turn (SA-123): Claude asks to Edit a file in the session's folder (`e2e-edit-<id end>.txt`, or `.md`
 * when `markdown`, written with EDIT_FILE_TEXT first), as a `can_use_tool` request, and waits. Allowed, the Edit runs
 * with `updatedInput`, as Claude Code's does: the file changes on disk, and an input other than the one asked for gets
 * the tool result Claude Code gives then (doc section 6b), "The user modified your proposed changes before accepting
 * them."
 */
async function editReply(started, n, markdown) {
  const messageId = `msg_e2e_${n}a`;
  const toolUseId = `toolu_e2e_${n}`;
  const requestId = `req-e2e-${n}`;
  const file = path.join(cwd, `e2e-edit-${sessionId.slice(-12)}.${markdown ? 'md' : 'txt'}`);
  writeFileSync(file, EDIT_FILE_TEXT);
  // The file as it stood before Claude's Edit is the prompt's checkpoint for it (rewind, SA-324).
  keepBefore(file);
  const input = { file_path: file, ...EDIT_ASK, replace_all: false };
  stream({ type: 'message_start', message: { id: messageId, role: 'assistant', model, content: [] } }, messageId);
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name: 'Edit', input: {} } }, messageId);
  finishBlock(messageId, { type: 'tool_use', id: toolUseId, name: 'Edit', input }, 'tool_use');
  stream({ type: 'content_block_stop', index: 0 }, messageId);
  stream({ type: 'message_stop' }, messageId);
  const answer = new Promise((resolve) => (turn.answer = { requestId, resolve }));
  out({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'Edit', display_name: 'Edit', input, description: `Edit ${path.basename(file)}`, tool_use_id: toolUseId, permission_suggestions: [] },
  });
  note('edit-asked', { requestId, file });
  const response = await answer;
  turn.answer = undefined;
  if (!response) {
    return interrupted(started, messageId, '');
  }
  note('edit-answered', { behavior: response.behavior, message: response.message, updatedInput: response.updatedInput });
  let toolResult;
  let useResult;
  if (response.behavior === 'allow') {
    const used = response.updatedInput ?? input;
    const before = readFileSync(file, 'utf8');
    const at = before.indexOf(used.old_string);
    const after = at < 0 ? before : before.slice(0, at) + used.new_string + before.slice(at + used.old_string.length);
    writeFileSync(file, after);
    const userModified = JSON.stringify(used) !== JSON.stringify(input);
    toolResult = {
      type: 'tool_result',
      tool_use_id: toolUseId,
      content: `The file ${file} has been updated successfully.${userModified ? '  The user modified your proposed changes before accepting them. .' : ''}`,
    };
    useResult = { filePath: file, oldString: used.old_string, newString: used.new_string, originalFile: before, structuredPatch: [], userModified, replaceAll: false };
  } else {
    toolResult = { type: 'tool_result', tool_use_id: toolUseId, content: String(response.message ?? 'Denied.'), is_error: true };
    useResult = `Error: ${response.message}`;
  }
  const uuid = logRecord({ type: 'user', message: { role: 'user', content: [toolResult] }, toolUseResult: useResult, sourceToolAssistantUUID: lastUuid });
  out({ type: 'user', message: { role: 'user', content: [toolResult] }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now(), tool_use_result: useResult });
  return closingText(started, `msg_e2e_${n}b`, response.behavior === 'allow' ? ['The edit ran.'] : ['The edit was declined,', 'so I am carrying on without it.']);
}

/** The questions a "question" turn asks (AskUserQuestion), in Claude Code's shape (doc section 14). */
const QUESTIONS = [
  { question: 'Which colour should the label be?', header: 'Colour', options: [{ label: 'Red', description: 'A warm label' }, { label: 'Blue', description: 'A cool label' }], multiSelect: false },
  {
    question: 'Which fruits go in the bowl?',
    header: 'Fruit',
    options: [
      { label: 'Apple', description: 'Crisp' },
      { label: 'Banana', description: 'Soft' },
      { label: 'Cherry', description: 'Small' },
    ],
    multiSelect: true,
  },
];

/** The questions a "three questions" turn asks: QUESTIONS and a third with longer choices (SA-488). */
const THREE_QUESTIONS = [
  ...QUESTIONS,
  {
    question: 'Where should the bowl go?',
    header: 'Place',
    options: [
      { label: 'Kitchen', description: 'By the window, where everyone passes it on the way out' },
      { label: 'Hall', description: 'By the door, next to the keys' },
    ],
    multiSelect: false,
  },
];

/**
 * A "question" turn: Claude asks QUESTIONS with AskUserQuestion and waits. Allowed with `updatedInput.answers`, the tool
 * result carries them, as Claude Code's does, and the reply repeats them; allowed without, the result says the user did
 * not answer; denied, it is the deny message as an error. A question `annotations` marks skipped has no pair in the
 * result, which ends with the skip sentence, as Claude Code 2.1.354's does. With `behind`, a Bash call in the same message
 * asks for permission first, so the question card waits behind that card (`permission-asked`, `permission-answered`). Its
 * result comes only once the questions are answered, as a slow command's would, so nothing else redraws the card.
 */
async function questionReply(started, n, questions = QUESTIONS, behind = false) {
  const messageId = `msg_e2e_${n}a`;
  const toolUseId = `toolu_e2e_${n}`;
  const requestId = `req-e2e-${n}`;
  const input = { questions };
  const bash = { command: 'echo stand-in', description: 'Print a word' };
  const at = behind ? 1 : 0;
  let bashResult = () => {};
  stream({ type: 'message_start', message: { id: messageId, role: 'assistant', model, content: [] } }, messageId);
  if (behind) {
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `${toolUseId}_bash`, name: 'Bash', input: {} } }, messageId);
    finishBlock(messageId, { type: 'tool_use', id: `${toolUseId}_bash`, name: 'Bash', input: bash }, null);
    stream({ type: 'content_block_stop', index: 0 }, messageId);
  }
  stream({ type: 'content_block_start', index: at, content_block: { type: 'tool_use', id: toolUseId, name: 'AskUserQuestion', input: {} } }, messageId);
  finishBlock(messageId, { type: 'tool_use', id: toolUseId, name: 'AskUserQuestion', input }, 'tool_use');
  stream({ type: 'content_block_stop', index: at }, messageId);
  stream({ type: 'message_stop' }, messageId);
  if (behind) {
    turn.first = {
      requestId: `${requestId}-bash`,
      resolve: (r) => {
        note('permission-answered', { behavior: r.behavior });
        bashResult = () => {
          const content = [{ type: 'tool_result', tool_use_id: `${toolUseId}_bash`, content: r.behavior === 'allow' ? 'stand-in\n' : String(r.message ?? 'Denied.'), is_error: r.behavior !== 'allow' }];
          const uuid = logRecord({ type: 'user', message: { role: 'user', content }, sourceToolAssistantUUID: lastUuid });
          out({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now() });
        };
      },
    };
    out({
      type: 'control_request',
      request_id: turn.first.requestId,
      request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Bash', input: bash, description: bash.description, tool_use_id: `${toolUseId}_bash`, permission_suggestions: [] },
    });
    note('permission-asked', { requestId: turn.first.requestId });
  }
  const answer = new Promise((resolve) => (turn.answer = { requestId, resolve }));
  out({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', display_name: 'AskUserQuestion', input, tool_use_id: toolUseId, requires_user_interaction: true },
  });
  note('question-asked', { requestId });
  const response = await answer;
  turn.answer = undefined;
  if (!response) {
    return interrupted(started, messageId, '');
  }
  bashResult();
  const answers = response.behavior === 'allow' ? (response.updatedInput?.answers ?? {}) : undefined;
  const annotations = response.updatedInput?.annotations;
  note('question-answered', { behavior: response.behavior, answers, annotations, message: response.message });
  const skipped = (q) => annotations?.[q]?.unanswered === 'skipped';
  const given = Object.entries(answers ?? {}).filter(([q]) => !skipped(q));
  const skips = questions.flatMap((q, i) => (skipped(q.question) ? [`question ${i + 1}`] : []));
  const toolResult = !answers
    ? { type: 'tool_result', tool_use_id: toolUseId, content: String(response.message ?? 'Denied.'), is_error: true }
    : given.length
      ? { type: 'tool_result', tool_use_id: toolUseId, content: `Your questions have been answered: ${given.map(([q, a]) => `"${q}"="${a}"`).join(', ')}. You can now continue with these answers in mind.${skips.length ? ` The user skipped ${skips.join(', ')}; a skip is not a yes.` : ''}` }
      : { type: 'tool_result', tool_use_id: toolUseId, content: 'The user did not answer the questions.' };
  const useResult = answers ? { questions, answers, ...(annotations ? { annotations } : {}) } : `Error: ${response.message}`;
  const uuid = logRecord({ type: 'user', message: { role: 'user', content: [toolResult] }, toolUseResult: useResult, sourceToolAssistantUUID: lastUuid });
  out({ type: 'user', message: { role: 'user', content: [toolResult] }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now(), tool_use_result: useResult });
  const second = `msg_e2e_${n}b`;
  stream({ type: 'message_start', message: { id: second, role: 'assistant', model, content: [] } }, second);
  const lines = !answers
    ? ['You skipped the questions,', 'so I am carrying on without them.']
    : given.length
      ? ['Thanks for the answers:', given.map(([q, a]) => `${q} ${a}.`).join(' ')]
      : ['You did not answer the questions.'];
  const { text, cut } = await streamText(second, 0, lines);
  if (cut) {
    return interrupted(started, second, text);
  }
  finishBlock(second, { type: 'text', text }, 'end_turn');
  stream({ type: 'content_block_stop', index: 0 }, second);
  stream({ type: 'message_stop' }, second);
  result(started, true);
  note('turn-end', { how: 'completed' });
}

/** What a "two questions" turn says before each of its questions, and the question it then asks, one per card. */
const TWO_QUESTIONS = [
  { intro: 'Before I start, the colour.', questions: [QUESTIONS[0]] },
  {
    intro: 'Thanks. Now the place.',
    questions: [{ question: 'Where should the bowl go?', header: 'Place', options: [{ label: 'Kitchen', description: 'By the window' }, { label: 'Hall', description: 'By the door' }], multiSelect: false }],
  },
];

/**
 * A "two questions" turn (SA-227): a text, then a question in the same message, and once it is answered, another text
 * with a second question close behind it, then a closing line that repeats the answers. Each question waits and is
 * answered as in a "question" turn; `question-asked` and `question-answered` carry the `round` (1 or 2).
 */
async function twoQuestionsReply(started, n) {
  const given = [];
  for (const [k, { intro, questions }] of TWO_QUESTIONS.entries()) {
    const messageId = `msg_e2e_${n}q${k}`;
    const toolUseId = `toolu_e2e_${n}_q${k}`;
    const requestId = `req-e2e-${n}-q${k}`;
    const input = { questions };
    stream({ type: 'message_start', message: { id: messageId, role: 'assistant', model, content: [] } }, messageId);
    const { text, cut } = await streamText(messageId, 0, [intro]);
    if (cut) {
      return interrupted(started, messageId, text);
    }
    finishBlock(messageId, { type: 'text', text }, null);
    stream({ type: 'content_block_stop', index: 0 }, messageId);
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: toolUseId, name: 'AskUserQuestion', input: {} } }, messageId);
    finishBlock(messageId, { type: 'tool_use', id: toolUseId, name: 'AskUserQuestion', input, caller: { type: 'direct' } }, 'tool_use');
    stream({ type: 'content_block_stop', index: 1 }, messageId);
    stream({ type: 'message_stop' }, messageId);
    const answer = new Promise((resolve) => (turn.answer = { requestId, resolve }));
    out({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', display_name: 'AskUserQuestion', input, tool_use_id: toolUseId, requires_user_interaction: true },
    });
    note('question-asked', { requestId, round: k + 1 });
    const response = await answer;
    turn.answer = undefined;
    if (!response) {
      return interrupted(started, messageId, '');
    }
    const answers = response.behavior === 'allow' ? (response.updatedInput?.answers ?? {}) : undefined;
    note('question-answered', { behavior: response.behavior, answers, message: response.message, round: k + 1 });
    const pairs = Object.entries(answers ?? {});
    given.push(...pairs.map(([, a]) => a));
    const toolResult = !answers
      ? { type: 'tool_result', tool_use_id: toolUseId, content: String(response.message ?? 'Denied.'), is_error: true }
      : pairs.length
        ? { type: 'tool_result', tool_use_id: toolUseId, content: `Your questions have been answered: ${pairs.map(([q, a]) => `"${q}"="${a}"`).join(', ')}. You can now continue with these answers in mind.` }
        : { type: 'tool_result', tool_use_id: toolUseId, content: 'The user did not answer the questions.' };
    const useResult = answers ? { questions, answers } : `Error: ${response.message}`;
    const uuid = logRecord({ type: 'user', message: { role: 'user', content: [toolResult] }, toolUseResult: useResult, sourceToolAssistantUUID: lastUuid });
    out({ type: 'user', message: { role: 'user', content: [toolResult] }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now(), tool_use_result: useResult });
  }
  return closingText(started, `msg_e2e_${n}z`, [`Done: ${given.join(', ') || 'no answers'}.`]);
}

/** How long a "todo" turn waits after each TodoWrite, so a scenario can see each list. */
const TODO_STEP_MS = 1500;
/** How long a `slowly` hook runs: long enough for the extension to read the log while it does. */
const HOOK_RUN_MS = 4000;

/** Whether this process has run its SessionStart hooks (once, before its first turn). */
let startHooksRun = false;

/**
 * The SessionStart hooks <CLAUDE_CONFIG_DIR>/e2e-session-start-hooks lists (SA-417), a JSON array of
 * `{ stdout, stderr, exitCode, ms }`, run as Claude Code runs a start's hooks: all at once before the first turn's init,
 * each `hook_started` at once, and each `hook_response` after its `ms`, so they finish in their own order. Each is
 * logged as it finishes, before the prompt's record, in the shape Claude Code 2.1.340 logs (doc section 17): a
 * `hook_success`, or for a non-zero exit code a `hook_non_blocking_error` whose stderr carries Claude Code's prefix.
 * Every hook of the start shares one `toolUseID`. Named `SessionStart:startup` for a new session, `:resume` otherwise.
 * Noted as `session-start-hooks` (`count`). Without the file, nothing happens.
 */
async function sessionStartHooks() {
  if (startHooksRun) {
    return;
  }
  startHooksRun = true;
  let hooks;
  try {
    hooks = JSON.parse(readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'e2e-session-start-hooks'), 'utf8'));
  } catch {
    return;
  }
  if (!Array.isArray(hooks) || !hooks.length) {
    return;
  }
  const name = newSession ? 'SessionStart:startup' : 'SessionStart:resume';
  const start = randomUUID();
  const ids = hooks.map(() => randomUUID());
  ids.forEach((id) => out({ type: 'system', subtype: 'hook_started', hook_id: id, hook_name: name, hook_event: 'SessionStart', uuid: randomUUID(), session_id: sessionId }));
  await Promise.all(
    hooks.map(async (h, i) => {
      const ms = Number(h.ms) || 0;
      await sleep(ms);
      const stdout = String(h.stdout ?? '');
      const stderr = String(h.stderr ?? '');
      const exitCode = Number(h.exitCode ?? 0);
      const command = `node hooks/start-${i + 1}.js`;
      out({ type: 'system', subtype: 'hook_response', hook_id: ids[i], hook_name: name, hook_event: 'SessionStart', output: stdout + stderr, stdout, stderr, exit_code: exitCode, outcome: exitCode === 0 ? 'success' : 'error', uuid: randomUUID(), session_id: sessionId });
      const attachment =
        exitCode === 0
          ? { type: 'hook_success', hookName: name, toolUseID: start, hookEvent: 'SessionStart', content: stdout.trim(), stdout, stderr, exitCode, command, durationMs: ms, hookKinds: ['ProjectHookText'] }
          : { type: 'hook_non_blocking_error', hookName: name, toolUseID: start, hookEvent: 'SessionStart', stderr: `Failed with non-blocking status code: ${stderr.trim() || 'No stderr output'}`, stdout, exitCode, command, durationMs: ms };
      logRecord({ type: 'attachment', attachment });
    }),
  );
  note('session-start-hooks', { count: hooks.length });
}

let unfinishedTold = false;

/**
 * Claude Code's notice that background agents didn't finish (SA-896, docs/dev/claude-stream-json.md "The notices a resume
 * writes"), for a session whose log asks for it and has no such notice yet: an `enqueue` and a user record before the
 * first message's, and on stdout a `task_notification` for each agent, then an init and a result of no turn. Noted as
 * `unfinished-notice` (`agentIds`). In a log that doesn't ask, nothing happens.
 */
function unfinishedNotice(init) {
  if (unfinishedTold) {
    return;
  }
  unfinishedTold = true;
  const text = readFileSync(logFile, 'utf8');
  if (!text.includes('the next start finds unfinished') || text.includes('<task-notification>')) {
    return;
  }
  const agents = text.split('\n').filter(Boolean).map((l) => JSON.parse(l).toolUseResult).filter((u) => u?.status === 'async_launched').map((u) => ({ id: u.agentId, name: u.description }));
  const ids = agents.map((a) => `<task-id>${a.id}</task-id>\n`).join('');
  const summary =
    agents.length === 1
      ? `Background agent "${agents[0].name}" didn't finish before the previous session ended`
      : `${agents.length} background agents didn't finish before the previous session ended: ${agents.map((a) => `"${a.name}" (${a.id})`).join(', ')}.`;
  const content = `<task-notification>\n${ids}<status>stopped</status>\n<summary>${summary}</summary>\n<note>Synthetic note for the e2e run.</note>\n</task-notification>`;
  for (const a of agents) {
    out({ type: 'system', subtype: 'task_notification', task_id: a.id, status: 'stopped', reason: 'unfinished_at_resume', summary, uuid: randomUUID(), session_id: sessionId });
  }
  for (const rec of [{ operation: 'enqueue', content }, { operation: 'dequeue' }]) {
    appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', ...rec, timestamp: now(), sessionId }) + '\n');
  }
  logRecord({ type: 'user', message: { role: 'user', content }, permissionMode, origin: { kind: 'task-notification' }, promptSource: 'system', rowSource: 'harness', queueSkipAttachments: true, queueTranscriptOnly: true });
  init();
  out({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, stop_reason: null, result: '', session_id: sessionId, duration_ms: 0, total_cost_usd: 0, permission_denials: [], origin: { kind: 'task-notification' } });
  note('unfinished-notice', { agentIds: agents.map((a) => a.id) });
}

/** One tool call and its result, logged and on stdout as Claude Code sends them. */
function toolCall(messageId, toolUseId, name, input, toolResult, extra = {}) {
  stream({ type: 'message_start', message: { id: messageId, role: 'assistant', model, content: [] } }, messageId);
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name, input: {} } }, messageId);
  finishBlock(messageId, { type: 'tool_use', id: toolUseId, name, input, caller: { type: 'direct' } }, 'tool_use');
  stream({ type: 'content_block_stop', index: 0 }, messageId);
  stream({ type: 'message_stop' }, messageId);
  return () => {
    const uuid = logRecord({ type: 'user', message: { role: 'user', content: [toolResult] }, ...(extra.log ?? {}), sourceToolAssistantUUID: lastUuid });
    out({ type: 'user', message: { role: 'user', content: [toolResult] }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now(), ...(extra.out ?? {}) });
  };
}

/** How long a "long tool" turn's Bash call runs: time for a scenario to press Send now while it does. */
const LONG_TOOL_MS = 5000;

/**
 * A "long tool" turn: a Bash call that runs LONG_TOOL_MS. A user line written while it runs joins the turn, as Claude
 * Code 2.1.332 takes it (docs/dev/claude-stream-json.md section 1): a `queue-operation` `enqueue` when it is written
 * (onLine), then, after the tool result, a `queued_command` attachment whose `source_uuid` is the uuid of the line's
 * replay, which comes next, and a `queue-operation` `remove`. One reply answers every prompt and one result ends the turn.
 * Interrupted while the tool runs, the lines it took in run as the next turns anyway.
 *
 * `changes` ("changing a file", SA-418): `e2e-mid-turn-<id end>.txt`, written with one line first, gets a second line
 * from a Write before the Bash call, and another in its place from a Write once a line has joined the turn.
 */
async function longToolReply(started, n, held = false, changes = false) {
  const toolUseId = `toolu_e2e_${n}`;
  const file = path.join(cwd, `e2e-mid-turn-${sessionId.slice(-12)}.txt`);
  const write = (part, content) => {
    const id = `${toolUseId}${part}`;
    const done = toolCall(`msg_e2e_${n}${part}`, id, 'Write', { file_path: file, content }, { type: 'tool_result', tool_use_id: id, content: `The file ${file} has been updated successfully.`, is_error: false });
    keepBefore(file);
    writeFileSync(file, content);
    done();
    note('mid-turn-file', { file, content });
  };
  if (changes) {
    writeFileSync(file, 'alpha\n');
    write('w', 'alpha\none\n');
  }
  const finish = toolCall(`msg_e2e_${n}a`, toolUseId, 'Bash', { command: 'sleep 5', description: 'Wait a while' }, { type: 'tool_result', tool_use_id: toolUseId, content: '', is_error: false });
  turn.joined = [];
  turn.toolRunning = true;
  note('tool-running');
  if (held) {
    // "until released" (SA-384): the tool runs until the scenario lets it finish, or an interrupt.
    await holdUntilReleased();
  }
  for (let waited = 0; !held && waited < LONG_TOOL_MS && !turn.interrupted; waited += 100) {
    await sleep(100);
  }
  turn.toolRunning = false;
  if (turn.interrupted) {
    queue.unshift(...turn.joined.map((j) => ({ text: j.text, content: j.content })));
    return interrupted(started, `msg_e2e_${n}a`, '');
  }
  finish();
  for (const j of turn.joined) {
    const deliveryId = randomUUID();
    logRecord({ type: 'attachment', attachment: { type: 'queued_command', prompt: j.content ?? j.text, source_uuid: j.uuid, delivery_id: deliveryId, commandMode: 'prompt', timestamp: j.at, rowSource: 'local' } });
    out({ type: 'user', message: { role: 'user', content: j.content ?? j.text }, session_id: sessionId, parent_tool_use_id: null, uuid: j.uuid, timestamp: now(), isReplay: true });
    appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', operation: 'remove', timestamp: now(), sessionId, content: j.text, reason: 'absorbed_mid_turn', commandUuid: j.uuid, deliveryId }) + '\n');
    note('joined-turn', { text: j.text });
  }
  if (changes && turn.joined.length) {
    write('x', 'alpha\ntwo\n');
  }
  const lines = ['The long tool call finished.', ...turn.joined.map((j) => `You also said: ${j.text}`)];
  return closingText(started, `msg_e2e_${n}b`, lines);
}

/**
 * A "plan card" turn (SA-186): Claude asks to leave plan mode with ExitPlanMode, as a `can_use_tool` request, and waits.
 * Approved, the process goes on in the mode a `setMode` grant names, else `default`, and says so in a `status` event
 * before the tool result, as Claude Code does (docs/dev/claude-stream-json.md section 6a). A session whose log says "no
 * auto mode" stays in `default` when approved into `auto`. Declined, it stays in plan mode. With `wide`,
 * the plan ends with a code block too wide for the card, which the keyboard stops at (SA-495).
 */
async function planReply(started, n, wide = false) {
  const messageId = `msg_e2e_${n}a`;
  const toolUseId = `toolu_e2e_${n}`;
  const requestId = `req-e2e-${n}`;
  const code = wide ? `\n\n\`\`\`\n${'stand_in_'.repeat(40)}\nsecond line\n\`\`\`` : '';
  const input = { plan: `## Plan\n\n1. Write the stand-in file.\n2. Check it.${code}`, planFilePath: path.join(cwd, 'stand-in-plan.md') };
  stream({ type: 'message_start', message: { id: messageId, role: 'assistant', model, content: [] } }, messageId);
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name: 'ExitPlanMode', input: {} } }, messageId);
  finishBlock(messageId, { type: 'tool_use', id: toolUseId, name: 'ExitPlanMode', input }, 'tool_use');
  stream({ type: 'content_block_stop', index: 0 }, messageId);
  stream({ type: 'message_stop' }, messageId);
  const answer = new Promise((resolve) => (turn.answer = { requestId, resolve }));
  out({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', display_name: 'ExitPlanMode', input, tool_use_id: toolUseId, requires_user_interaction: true },
  });
  note('plan-asked', { requestId });
  const response = await answer;
  turn.answer = undefined;
  if (!response) {
    return interrupted(started, messageId, '');
  }
  note('plan-answered', { behavior: response.behavior, message: response.message, updatedPermissions: response.updatedPermissions });
  const allowed = response.behavior === 'allow';
  if (allowed) {
    const grant = (Array.isArray(response.updatedPermissions) ? response.updatedPermissions : []).find((g) => g.type === 'setMode' && g.destination === 'session');
    permissionMode = grant?.mode ?? 'default';
    if (permissionMode === 'auto' && readFileSync(logFile, 'utf8').includes('no auto mode')) {
      permissionMode = 'default';
      note('mode-refused', { asked: 'auto' });
    }
    out({ type: 'system', subtype: 'status', status: null, permissionMode, uuid: randomUUID(), session_id: sessionId });
    note('mode-now', { permissionMode });
  }
  const toolResult = allowed
    ? { type: 'tool_result', tool_use_id: toolUseId, content: 'User has approved your plan. You can now start coding.' }
    : { type: 'tool_result', tool_use_id: toolUseId, content: String(response.message ?? 'Denied.'), is_error: true };
  const uuid = logRecord({ type: 'user', message: { role: 'user', content: [toolResult] }, sourceToolAssistantUUID: lastUuid });
  out({ type: 'user', message: { role: 'user', content: [toolResult] }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now() });
  return closingText(started, `msg_e2e_${n}b`, allowed ? ['The plan is approved,', 'so I am starting on it.'] : ['The plan was not approved,', 'so I am still planning.']);
}

/** A closing text block and the turn's result. */
async function closingText(started, messageId, lines, holdAfter = 0) {
  stream({ type: 'message_start', message: { id: messageId, role: 'assistant', model, content: [] } }, messageId);
  const { text, cut } = await streamText(messageId, 0, lines, LINE_MS, holdAfter);
  if (cut) {
    return interrupted(started, messageId, text);
  }
  finishBlock(messageId, { type: 'text', text }, 'end_turn');
  stream({ type: 'content_block_stop', index: 0 }, messageId);
  stream({ type: 'message_stop' }, messageId);
  result(started, true);
  note('turn-end', { how: 'completed' });
}

/**
 * A "todo" turn: three TodoWrite calls in Claude Code's shape (doc section 17), TODO_STEP_MS apart: three steps with the
 * first in progress, then the first done and the second in progress, then all done. Then a short reply. With `held`
 * ("until released" in the message, SA-470), it holds after each call until the scenario releases it, in place of
 * TODO_STEP_MS, so three releases see it through.
 */
async function todoReply(started, n, held) {
  const steps = [
    ['in_progress', 'pending', 'pending'],
    ['completed', 'in_progress', 'pending'],
    ['completed', 'completed', 'completed'],
  ];
  const names = ['Read the notes', 'Write the summary', 'Check the summary'];
  let before = [];
  for (const [k, statuses] of steps.entries()) {
    if (turn.interrupted) {
      return interrupted(started, `msg_e2e_${n}t${k}`, '');
    }
    const todos = names.map((content, i) => ({ content, status: statuses[i], activeForm: content.replace(/^(\w+)/, '$1ing') }));
    const content = 'Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable';
    const useResult = { oldTodos: before, newTodos: todos };
    const toolUseId = `toolu_e2e_${n}_t${k}`;
    toolCall(`msg_e2e_${n}t${k}`, toolUseId, 'TodoWrite', { todos }, { type: 'tool_result', tool_use_id: toolUseId, content }, { log: { toolUseResult: useResult }, out: { tool_use_result: useResult } })();
    note('todo-write', { step: k + 1 });
    before = todos;
    if (held) await holdUntilReleased();
    else await sleep(TODO_STEP_MS);
  }
  return closingText(started, `msg_e2e_${n}z`, ['All three steps are done.']);
}

/**
 * A "hook" turn: a Bash call that a PreToolUse hook blocks with exit code 2, as Claude Code reports it with
 * --include-hook-events (doc section 17): hook_started, hook_response, then the error tool result. Without the flag the
 * hook still blocks, but no hook event is sent. With `slowly`, the hook takes HOOK_RUN_MS between hook_started and
 * hook_response, as a real hook script does, so the extension reads the log (which has the call by then) while it runs.
 */
async function hookReply(started, n, slowly) {
  const toolUseId = `toolu_e2e_${n}`;
  const reason = 'Shell commands are blocked in this folder by the stand-in hook';
  const finish = toolCall(
    `msg_e2e_${n}a`,
    toolUseId,
    'Bash',
    { command: 'ls', description: 'List files' },
    { type: 'tool_result', content: `PreToolUse:Bash hook error: [stand-in-hook]: ${reason}`, is_error: true, tool_use_id: toolUseId },
    { out: { tool_result_meta: [{ id: toolUseId, non_execution_kind: 'permission-rule', permission_decision: { decision: 'reject', source: 'hook', reason_type: 'hook' } }] } },
  );
  const events = args.includes('--include-hook-events');
  const hookId = randomUUID();
  if (events) {
    out({ type: 'system', subtype: 'hook_started', hook_id: hookId, hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', uuid: randomUUID(), session_id: sessionId });
  }
  if (slowly) {
    note('hook-running');
    await sleep(HOOK_RUN_MS);
  }
  if (events) {
    out({ type: 'system', subtype: 'hook_response', hook_id: hookId, hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', output: reason, stdout: '', stderr: reason, exit_code: 2, outcome: 'error', uuid: randomUUID(), session_id: sessionId });
  }
  note('hook-blocked', { events });
  finish();
  return closingText(started, `msg_e2e_${n}b`, ['A hook blocked the command,', 'so I could not list the files.']);
}

/** How long a "foreground subagent" turn's subagent spends on each of its steps, so a scenario can see it running. */
const SUBAGENT_STEP_MS = 2500;
/** The model and effort the "foreground subagent" turn's subagent runs at, unlike the main session's. */
const SUBAGENT_MODEL = 'claude-sonnet-5-5';
const SUBAGENT_EFFORT = 'low';
/** The reply the "foreground subagent" turn's subagent sends back. */
const SUBAGENT_REPLY = 'The stand-in notes have three lines.';
/** The Bash steps a "long foreground subagent" adds: about a minute, time to open the confirm and stop it (SA-280). */
const LONG_SUBAGENT_STEPS = 24;

/**
 * The running subagents a `stop_task` can stop (SA-280), by agent id: each one's stop, which it acts on within 100 ms.
 * An agent not in here has ended, and a stop_task for it changes nothing, as in Claude Code.
 */
const stoppable = new Map();

/**
 * What Claude Code 2.1.337 writes in a stopped run's own log (docs/dev/claude-stream-json.md section 1b): the call it
 * was in declined as the user's, then the harness's "[Request interrupted by user for tool use]" row; and in its meta
 * file, `stoppedByUser` in place of `finished`.
 */
function writeStopped(sidechain, toolId, metaFile) {
  if (toolId) {
    const rejected = "The user doesn't want to proceed with this tool use. The tool use was rejected. STOP what you are doing and wait for the user to tell you how to proceed.";
    sidechain({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: rejected, is_error: true, tool_use_id: toolId }] }, toolUseResult: 'User rejected tool use', toolDenialKind: 'user-rejected' });
  }
  sidechain({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] }, rowSource: 'harness' });
  try {
    writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(readFileSync(metaFile, 'utf8')), stoppedByUser: true }));
  } catch {
    // No meta file: the log's row says it all the same.
  }
}

/** What the subagent a "nested foreground subagent" turn's subagent starts was asked to do (SA-295). */
const NESTED_DESCRIPTION = 'Recount the stand-in notes';
const NESTED_PROMPT = 'Count the lines in the stand-in notes again.';

/**
 * The subagent a "nested foreground subagent" turn's subagent starts in the foreground (SA-295), as Claude Code
 * 2.1.337 leaves one (docs/dev/claude-stream-json.md section 1b): its log flat in the same `subagents/` folder, and a
 * meta file with `parentAgentId` and `spawnDepth: 2`. Its first step is logged before its parent's Agent call, so the
 * parent's view finds a log with a step when the call shows. It runs LONG_SUBAGENT_STEPS Bash steps, SUBAGENT_STEP_MS
 * apart, then replies, and only then does the parent's log get the call's result. A stop_task stops it alone: its log
 * and meta file as a stopped run's, and the parent's call gets Claude Code's stop text. Notes `subagent-running` with
 * `nested: true` once its log has a step, and `subagent-stopped` when stopped.
 */
async function nestedSubagent(dir, n, parentId, parentSidechain, parentMessage, bash) {
  const agentId = `${parentId}n`;
  const toolUseId = `toolu_e2e_${n}_nest`;
  const runLog = path.join(dir, `agent-${agentId}.jsonl`);
  const metaFile = path.join(dir, `agent-${agentId}.meta.json`);
  writeFileSync(
    metaFile,
    JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: NESTED_DESCRIPTION, toolUseId, parentAgentId: parentId, spawnDepth: 2, requestShape: 'foreground' }),
  );
  let parent = null;
  let k = 0;
  const sidechain = (rec) => {
    const uuid = randomUUID();
    appendFileSync(runLog, JSON.stringify({ parentUuid: parent, isSidechain: true, agentId, ...rec, uuid, timestamp: now(), userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId, version: VERSION }) + '\n');
    parent = uuid;
  };
  const message = (content, stopReason) => ({ ...assistantMessage(`msg_e2e_${n}n${++k}`, content, stopReason), model: SUBAGENT_MODEL });
  let current;
  const step = () => {
    current = `toolu_e2e_${n}_n${k + 1}`;
    sidechain({ type: 'assistant', message: message([{ type: 'tool_use', id: current, name: bash[0], input: bash[1] }], 'tool_use'), effort: SUBAGENT_EFFORT });
  };
  sidechain({ type: 'user', message: { role: 'user', content: NESTED_PROMPT } });
  step();
  parentSidechain({
    type: 'assistant',
    message: parentMessage([{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { subagent_type: 'general-purpose', description: NESTED_DESCRIPTION, prompt: NESTED_PROMPT } }], 'tool_use'),
    effort: SUBAGENT_EFFORT,
  });
  let stopped = false;
  stoppable.set(agentId, () => (stopped = true));
  note('subagent-running', { agentId, tool: bash[0], nested: true });
  for (let i = 0; i < LONG_SUBAGENT_STEPS && !stopped && !turn.interrupted; i++) {
    for (let waited = 0; waited < SUBAGENT_STEP_MS && !turn.interrupted && !stopped; waited += 100) {
      await sleep(100);
    }
    if (stopped || turn.interrupted) {
      break;
    }
    sidechain({ type: 'user', message: { role: 'user', content: [{ tool_use_id: current, type: 'tool_result', content: bash[2] }] } });
    step();
  }
  stoppable.delete(agentId);
  if (stopped) {
    writeStopped(sidechain, current, metaFile);
    parentSidechain({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: '[Request interrupted by user for tool use]', is_error: true }] },
      toolUseResult: 'Error: [Request interrupted by user for tool use]',
      toolDenialKind: 'interrupted',
    });
    note('subagent-stopped', { agentId });
    return;
  }
  sidechain({ type: 'user', message: { role: 'user', content: [{ tool_use_id: current, type: 'tool_result', content: bash[2] }] } });
  sidechain({ type: 'assistant', message: message([{ type: 'text', text: SUBAGENT_REPLY }], 'end_turn'), effort: SUBAGENT_EFFORT });
  parentSidechain({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: SUBAGENT_REPLY }, { type: 'text', text: `agentId: ${agentId}` }] }] },
    toolUseResult: { status: 'completed', agentId, agentType: 'general-purpose' },
  });
}

/**
 * A "foreground subagent" turn (SA-232): an Agent call with no `run_in_background`, so the main log has no result for
 * it until the subagent is done. Meanwhile the subagent writes its own log under `<session>/subagents/`, in the
 * sidechain records Claude Code writes there (test/fixtures/claude-code/subagent-progress.jsonl), with a meta file
 * that ties it to the call: a prompt, a Read, a Bash call, each SUBAGENT_STEP_MS apart, then its reply with
 * `end_turn`. Then the call's result reaches the main log, in the shape of a finished foreground run, and a short reply
 * ends the turn. Notes `subagent-running` once its log has a step, and `subagent-done` when the result is logged.
 *
 * `handsBack` ("hands back" in the message, SA-233): the subagent reports through SubagentHandback, as Claude Code
 * 2.1.336 does in auto mode (docs/dev/claude-stream-json.md section 1a). The call's result then only points at the
 * report, lines written while the subagent runs join the turn after that result (as in longToolReply), and the report
 * follows as a queued command Claude Code put in itself: a `queued_command` attachment with an `origin` of kind `peer`,
 * and a replay with `isSynthetic` (noted as `handback`). The turn then goes on with a Bash call that runs
 * HANDBACK_TOOL_MS before its closing text, so a scenario can check the chat still shows it running.
 */
async function subagentReply(started, n, handsBack = false, long = false, nested = false, typed = false) {
  const toolUseId = `toolu_e2e_${n}`;
  const agentId = `ae2e${sessionId.replace(/[^a-f0-9]/g, '').slice(-8)}${String(n).padStart(4, '0')}`;
  const description = 'Count the stand-in notes';
  const prompt = 'Count the lines in the stand-in notes.';
  // A typed subagent (SA-298) is a named agent, so its card shows the type's name and a "subagent" pill.
  const agentType = typed ? 'release-checker' : 'general-purpose';
  const pointer = `This agent's report was delivered to you as a message from "${agentId}" (its SubagentHandback call). Read it there; it is not repeated here.`;
  const finish = toolCall(
    `msg_e2e_${n}a`,
    toolUseId,
    'Agent',
    { subagent_type: agentType, description, prompt, ...(handsBack ? { run_in_background: false } : {}) },
    {
      type: 'tool_result',
      tool_use_id: toolUseId,
      content: [
        { type: 'text', text: handsBack ? pointer : SUBAGENT_REPLY },
        { type: 'text', text: `agentId: ${agentId} (use SendMessage with to: '${agentId}' to continue this agent)` },
      ],
    },
    {
      log: { toolUseResult: { status: 'completed', agentId, agentType, ...(handsBack ? { handback: 'send', handbackReport: { text: SUBAGENT_REPLY } } : {}) } },
      out: { tool_use_result: { status: 'completed', agentId, agentType, ...(handsBack ? { handback: 'send', handbackReport: { text: SUBAGENT_REPLY } } : {}) } },
    },
  );
  if (handsBack) {
    turn.joined = [];
    turn.toolRunning = true;
  }
  const dir = path.join(path.dirname(logFile), sessionId, 'subagents');
  mkdirSync(dir, { recursive: true });
  const runLog = path.join(dir, `agent-${agentId}.jsonl`);
  writeFileSync(path.join(dir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType, isBuiltIn: !typed, description, toolUseId, spawnDepth: 1 }));
  let parent = null;
  let k = 0;
  const sidechain = (rec) => {
    const uuid = randomUUID();
    appendFileSync(runLog, JSON.stringify({ parentUuid: parent, isSidechain: true, agentId, ...rec, uuid, timestamp: now(), userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId, version: VERSION }) + '\n');
    parent = uuid;
  };
  // The subagent runs on a model and effort of its own, logged on each of its assistant records as Claude Code logs
  // them (SA-278): message.model and a top-level effort.
  const message = (content, stopReason) => ({ ...assistantMessage(`msg_e2e_${n}s${++k}`, content, stopReason), model: SUBAGENT_MODEL });
  let current;
  const step = (name, input, output) => {
    const id = `toolu_e2e_${n}_s${k + 1}`;
    current = id;
    sidechain({ type: 'assistant', message: message([{ type: 'tool_use', id, name, input }], 'tool_use'), effort: SUBAGENT_EFFORT });
    return () => sidechain({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: output }] } });
  };
  sidechain({ type: 'user', message: { role: 'user', content: prompt } });
  const bash = ['Bash', { command: 'wc -l stand-in-notes.txt', description: 'Count the lines' }, '3 stand-in-notes.txt'];
  if (nested) {
    note('subagent-running', { agentId, tool: 'Agent' });
    await nestedSubagent(dir, n, agentId, sidechain, message, bash);
  }
  const steps = [['Read', { file_path: path.join(cwd, 'stand-in-notes.txt') }, '1\tone\n2\ttwo\n3\tthree'], bash, ...(long ? Array(LONG_SUBAGENT_STEPS).fill(bash) : [])];
  // stop_task (SA-280) stops it where it is, and the turn goes on.
  let stopped = false;
  stoppable.set(agentId, () => (stopped = true));
  for (const [name, input, output] of steps) {
    const done = step(name, input, output);
    note('subagent-running', { agentId, tool: name });
    for (let waited = 0; waited < SUBAGENT_STEP_MS && !turn.interrupted && !stopped; waited += 100) {
      await sleep(100);
    }
    if (turn.interrupted) {
      stoppable.delete(agentId);
      turn.toolRunning = false;
      queue.unshift(...(turn.joined ?? []).map((j) => ({ text: j.text, content: j.content })));
      return interrupted(started, `msg_e2e_${n}a`, '');
    }
    if (stopped) {
      writeStopped(sidechain, current, path.join(dir, `agent-${agentId}.meta.json`));
      turn.toolRunning = false;
      // The Agent call's result is Claude Code's stop text, and the main session carries on (doc section 1b).
      const result = { type: 'tool_result', tool_use_id: toolUseId, content: '[Request interrupted by user for tool use]', is_error: true };
      const uuid = logRecord({ type: 'user', message: { role: 'user', content: [result] }, toolUseResult: 'Error: [Request interrupted by user for tool use]', toolDenialKind: 'interrupted', sourceToolAssistantUUID: lastUuid });
      out({ type: 'user', message: { role: 'user', content: [result] }, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: now() });
      note('subagent-stopped', { agentId });
      absorbJoined();
      return closingText(started, `msg_e2e_${n}b`, ['The subagent was stopped before it finished.']);
    }
    done();
  }
  stoppable.delete(agentId);
  if (!handsBack) {
    sidechain({ type: 'assistant', message: message([{ type: 'text', text: SUBAGENT_REPLY }], 'end_turn'), effort: SUBAGENT_EFFORT });
    finish();
    note('subagent-done', { agentId });
    return closingText(started, `msg_e2e_${n}b`, ['The subagent counted the notes.']);
  }
  const back = step('SubagentHandback', { message: SUBAGENT_REPLY }, 'Report delivered.');
  back();
  turn.toolRunning = false;
  finish();
  note('subagent-done', { agentId });
  absorbJoined();
  handBack(agentId, SUBAGENT_REPLY, `toolu_e2e_${n}_back`, false);
  // The turn goes on after the report: one more tool call, then the closing text.
  const tidyId = `toolu_e2e_${n}_tidy`;
  const tidied = toolCall(`msg_e2e_${n}c`, tidyId, 'Bash', { command: 'echo tidy', description: 'Tidy up' }, { type: 'tool_result', tool_use_id: tidyId, content: 'tidy', is_error: false });
  note('after-handback-tool');
  for (let waited = 0; waited < HANDBACK_TOOL_MS && !turn.interrupted; waited += 100) {
    await sleep(100);
  }
  if (turn.interrupted) {
    return interrupted(started, `msg_e2e_${n}c`, '');
  }
  tidied();
  return closingText(started, `msg_e2e_${n}b`, ['The subagent counted the notes,', 'and I tidied up after it.']);
}

/** How long a "hands back" turn's last tool call runs after the report came back. */
const HANDBACK_TOOL_MS = 4000;
/** How long a "background agent" turn's agent runs after that turn has ended, before it reports back. */
const BACKGROUND_AGENT_MS = 2500;

/**
 * A "background agent" turn (SA-233): an Agent call with `run_in_background: true`, whose result says it was launched,
 * and a short reply that ends the turn. BACKGROUND_AGENT_MS later the agent reports back, and Claude Code starts a turn
 * of its own for the report, ahead of any line written meanwhile (handbackTurn). With `held` ("until released" in the
 * message, SA-466), that turn holds after its first line until the scenario releases it. With `asks` (`permission` or
 * `question`), the agent asks at once and reports back when it has its answer instead (agentAsks).
 */
async function backgroundAgentReply(started, n, held = false, asks = undefined) {
  const toolUseId = `toolu_e2e_${n}`;
  const agentId = `ae2e${sessionId.replace(/[^a-f0-9]/g, '').slice(-8)}${String(n).padStart(4, '0')}`;
  const launched = toolCall(
    `msg_e2e_${n}a`,
    toolUseId,
    'Agent',
    { subagent_type: 'general-purpose', description: 'Count the stand-in notes', prompt: 'Count the lines in the stand-in notes.', run_in_background: true },
    { type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${agentId}` }] },
    { log: { toolUseResult: { status: 'async_launched', agentId } }, out: { tool_use_result: { status: 'async_launched', agentId } } },
  );
  launched();
  const report = () => {
    queue.unshift({ handback: { agentId, toolUseId: `toolu_e2e_${n}_back`, held } });
    void pump();
  };
  if (asks) {
    agentAsks(agentId, n, asks, report);
  } else {
    setTimeout(report, BACKGROUND_AGENT_MS).unref?.();
  }
  return closingText(started, `msg_e2e_${n}b`, ['The agent is counting the notes in the background.']);
}

/** What the background agents ask, by request id: how each takes its answer. They outlive the turn (SA-892). */
const agentAnswers = new Map();

/**
 * A background agent asks for permission to run a command, or a fork asks a question: the `can_use_tool` request with the
 * agent's `agent_id`, as Claude Code 2.1.358 sends it (doc section 6). It waits however many turns end meanwhile. Noted as
 * `agent-asked` and `agent-answered`. Once answered, the agent ends and reports back.
 */
function agentAsks(agentId, n, asks, report) {
  const requestId = `req-e2e-${n}-agent`;
  const input = asks === 'question' ? { questions: [QUESTIONS[0]] } : { command: 'echo agent', description: 'Print a word for the agent' };
  const tool = asks === 'question' ? 'AskUserQuestion' : 'Bash';
  agentAnswers.set(requestId, (response) => {
    note('agent-answered', { agentId, behavior: response.behavior, answers: response.updatedInput?.answers });
    out({ type: 'system', subtype: 'task_notification', task_id: agentId, status: 'completed', summary: 'done', uuid: randomUUID(), session_id: sessionId });
    report();
  });
  out({
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: tool,
      display_name: tool,
      input,
      ...(asks === 'question' ? { requires_user_interaction: true } : { description: input.description, permission_suggestions: [] }),
      tool_use_id: `toolu_e2e_${n}_agent`,
      agent_id: agentId,
    },
  });
  note('agent-asked', { requestId, agentId });
}

/**
 * The turn Claude Code starts by itself for a background agent's report: its `init`, the report as a replay with
 * `isSynthetic` (handBack), and a reply about it, streamed slowly, then its own `result`. Noted as `handback-turn-start`
 * and `turn-end`. `held` holds it after the first line (holdUntilReleased).
 */
async function handbackTurn({ agentId, toolUseId, held = false }) {
  const n = ++turnSeq;
  const started = Date.now();
  turn = { interrupted: false };
  note('handback-turn-start', { agentId });
  out({ type: 'system', subtype: 'init', session_id: sessionId, model, permissionMode, tools: ['Bash', 'Edit', 'Read', 'Write'], claude_code_version: VERSION, cwd });
  await sleep(150);
  handBack(agentId, SUBAGENT_REPLY, toolUseId, true);
  await closingText(started, `msg_e2e_${n}a`, ['The background agent reported back.', 'It says the notes have three lines.', 'Nothing else to do there.', 'That is all.'], held ? 1 : 0);
  turn = undefined;
}

/**
 * The turn Claude Code runs by itself after a background agent was stopped (SA-280, doc section 1b): the main log's
 * `enqueue` and the `<task-notification>` that says it was killed, as a user record from the task notifier, its
 * replay with `isSynthetic`, then a short reply and its own `result`. Noted as `stopped-turn-start` and `turn-end`.
 */
async function stoppedTurn({ agentId, toolUseId, description }) {
  const n = ++turnSeq;
  const started = Date.now();
  turn = { interrupted: false };
  note('stopped-turn-start', { agentId });
  const text = `<task-notification>\n<task-id>${agentId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>killed</status>\n<summary>Agent "${description}" was stopped by user</summary>\n</task-notification>`;
  appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: now(), sessionId, content: text }) + '\n');
  out({ type: 'system', subtype: 'init', session_id: sessionId, model, permissionMode, tools: ['Bash', 'Edit', 'Read', 'Write'], claude_code_version: VERSION, cwd });
  const origin = { kind: 'task-notification' };
  const uuid = logRecord({ type: 'user', message: { role: 'user', content: text }, origin });
  out({ type: 'user', message: { role: 'user', content: text }, session_id: sessionId, parent_tool_use_id: null, uuid, timestamp: now(), isReplay: true, isSynthetic: true, origin });
  await closingText(started, `msg_e2e_${n}a`, ['The background agent was stopped.']);
  turn = undefined;
}

/**
 * The turn Claude Code runs by itself for a background task that has finished, ahead of the message that waits (SA-533),
 * in the real 2.1.357 shape (doc section 1a): the notification's user record and an `init`, with no replay. It holds until
 * released, and then the process dies in it. Noted as `notified-turn-start`, then `exit` with code 1.
 *
 * `joins` ("during a task notification", SA-534): the turn makes a Bash call that runs until released, takes that message
 * in at the tool result (absorbJoined), and ends with one reply and one result: `joined-turn`, then `turn-end`.
 */
async function notifiedTurn(joins) {
  const started = Date.now();
  turn = { interrupted: false, joined: joins ? [joins] : [] };
  const text = '<task-notification>\n<task-id>be2enotes</task-id>\n<status>completed</status>\n<summary>Background command "Count the notes" completed (exit code 0)</summary>\n</task-notification>';
  logRecord({ type: 'user', message: { role: 'user', content: text }, origin: { kind: 'task-notification' } });
  note('notified-turn-start');
  out({ type: 'system', subtype: 'init', session_id: sessionId, model, permissionMode, tools: ['Bash', 'Edit', 'Read', 'Write'], claude_code_version: VERSION, cwd });
  if (joins) {
    const n = ++turnSeq;
    const toolUseId = `toolu_e2e_${n}`;
    const finish = toolCall(`msg_e2e_${n}a`, toolUseId, 'Bash', { command: 'wc -l notes.txt', description: 'Count the notes' }, { type: 'tool_result', tool_use_id: toolUseId, content: '3 notes.txt', is_error: false });
    await holdUntilReleased();
    finish();
    absorbJoined();
    await closingText(started, `msg_e2e_${n}b`, ['The background count is done.', `You also said: ${joins.text}`]);
    turn = undefined;
    return;
  }
  await holdUntilReleased();
  note('exit', { code: 1 });
  process.exit(1);
}

/** When this process started, as its registry entry says. */
const STARTED_AT = Date.now();
let registryFile;

/**
 * Writes this process's entry in Claude Code's registry of running processes (`<CLAUDE_CONFIG_DIR>/sessions/<pid>.json`),
 * as Claude Code does, so the transcript's notice lists what this chat still runs in the background ("Still running in
 * this chat"). Only a "messageable agent" turn writes it, so scenarios with no such agent see no change (SA-280); it
 * goes when the process exits.
 */
function register() {
  if (registryFile || !process.env.CLAUDE_CONFIG_DIR || !sessionId) {
    return;
  }
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions');
  mkdirSync(dir, { recursive: true });
  registryFile = path.join(dir, `${process.pid}.json`);
  writeFileSync(registryFile, JSON.stringify({ pid: process.pid, sessionId, cwd, startedAt: STARTED_AT, kind: 'interactive', entrypoint: 'sdk-cli', status: 'idle', updatedAt: Date.now() }));
  process.on('exit', () => rmSync(registryFile, { force: true }));
}

/** The background shells a "background shells" turn started and no stop_task has stopped, by task id (SA-294). */
const shells = new Map();

/**
 * A "background shells" turn (SA-294): two Bash calls with `run_in_background: true`, each as Claude Code 2.1.337 makes
 * one (doc section 1b): the call, `task_started` with `task_type: local_bash` and `is_backgrounded`, and the result
 * whose `toolUseResult.backgroundTaskId` is the task id, then a one-line reply. Writes the registry entry, so the
 * notice lists the shells as this chat's. Noted as `shells-running`. `report`: "background shells that report"
 * (SA-439), whose stop queues a turn of the stand-in's own (shellReportTurn).
 */
async function backgroundShellsReply(started, n, report = false) {
  register();
  const specs = [
    { command: 'npm run watch -- --notes', description: 'Watch the stand-in notes' },
    { command: 'tail -f stand-in.log', description: 'Tail the stand-in log' },
  ];
  const ids = [];
  for (const [i, spec] of specs.entries()) {
    const toolUseId = `toolu_e2e_${n}_sh${i}`;
    const taskId = `be2e${String(n).padStart(2, '0')}${i}${sessionId.replace(/[^a-z0-9]/g, '').slice(-4)}`;
    const text = `Command running in background with ID: ${taskId}. Output is being written to: ${path.join(path.dirname(logFile), sessionId, 'tasks', `${taskId}.output`)}. You will be notified when it completes.`;
    const result = { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: taskId };
    const done = toolCall(`msg_e2e_${n}s${i}`, toolUseId, 'Bash', { ...spec, run_in_background: true }, { type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: false }, {
      log: { toolUseResult: result },
      out: { tool_use_result: result },
    });
    out({ type: 'system', subtype: 'task_started', task_id: taskId, task_type: 'local_bash', tool_use_id: toolUseId, description: spec.description, is_backgrounded: true, uuid: randomUUID(), session_id: sessionId });
    done();
    shells.set(taskId, { toolUseId, description: spec.description, report });
    ids.push(taskId);
    await sleep(100);
  }
  note('shells-running', { taskIds: ids });
  return closingText(started, `msg_e2e_${n}c`, ['Both shells are running in the background.']);
}

/**
 * stop_task for a background shell (SA-294): what Claude Code 2.1.337 sends and writes for one stopped while the
 * session is idle (doc section 1b): `task_updated` killed, `task_notification` stopped, `background_tasks_changed` with
 * the shells left; in the main log only a `queue-operation` `enqueue` of the killed notification, and no turn.
 */
function stopShell(taskId) {
  const shell = shells.get(taskId);
  shells.delete(taskId);
  out({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'killed', end_time: Date.now() }, uuid: randomUUID(), session_id: sessionId });
  out({ type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: shell.toolUseId, status: 'stopped', summary: shell.description, uuid: randomUUID(), session_id: sessionId });
  const left = [...shells].map(([id, s]) => ({ task_id: id, task_type: 'local_bash', description: s.description }));
  out({ type: 'system', subtype: 'background_tasks_changed', tasks: left, uuid: randomUUID(), session_id: sessionId });
  const output = path.join(path.dirname(logFile), sessionId, 'tasks', `${taskId}.output`);
  const text = `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${shell.toolUseId}</tool-use-id>\n<output-file>${output}</output-file>\n<status>killed</status>\n<summary>Task "${shell.description}" was stopped by the user or by the app connected to this session</summary>\n</task-notification>`;
  appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: now(), sessionId, content: text }) + '\n');
  if (shell.report && !queue.some((q) => q.shellReport)) {
    // "background shells that report" (SA-439): a turn the stand-in runs by itself, queued at once and started
    // SHELL_REPORT_DELAY_MS later, so a rewind_conversation sent meanwhile is refused with commands_queued. One turn
    // for the first such shell stopped.
    queue.push({ shellReport: { taskId, toolUseId: shell.toolUseId, description: shell.description, text } });
    setTimeout(() => void pump(), SHELL_REPORT_DELAY_MS);
  }
}

/** How long after the stop the turn a reporting shell's stop queues starts (SA-439). */
const SHELL_REPORT_DELAY_MS = 1000;
/** How long that turn holds before its reply: time to look at both message boxes while the rewind waits on it. */
const SHELL_REPORT_HOLD_MS = 5000;

/**
 * The turn a stopped "background shells that report" shell queues (SA-439): a test device, standing for any turn
 * Claude Code queues by itself while a rewind waits (the probe saw one after an agent's stop, docs/dev/
 * rewind-and-checkpoints.md). Its prompt is the shell's `<task-notification>`, as stoppedTurn's is, then it holds
 * SHELL_REPORT_HOLD_MS and gives a one-line reply. Noted as `shell-report-turn-start` and `turn-end`.
 */
async function shellReportTurn({ taskId, text }) {
  const n = ++turnSeq;
  const started = Date.now();
  turn = { interrupted: false };
  note('shell-report-turn-start', { taskId });
  out({ type: 'system', subtype: 'init', session_id: sessionId, model, permissionMode, tools: ['Bash', 'Edit', 'Read', 'Write'], claude_code_version: VERSION, cwd });
  const origin = { kind: 'task-notification' };
  const uuid = logRecord({ type: 'user', message: { role: 'user', content: text }, origin });
  out({ type: 'user', message: { role: 'user', content: text }, session_id: sessionId, parent_tool_use_id: null, uuid, timestamp: now(), isReplay: true, isSynthetic: true, origin });
  await sleep(SHELL_REPORT_HOLD_MS);
  await closingText(started, `msg_e2e_${n}a`, ['The background shell was stopped.']);
  turn = undefined;
}

/** How long a "messageable agent" turn's agent spends on each of its steps. */
const MESSAGEABLE_STEP_MS = 1500;
/** How many steps it takes before it ends by itself: time to open its run and send it a message. */
const MESSAGEABLE_STEPS = 40;
/** The same with "quick" in the message: it ends by itself soon after it starts. */
const QUICK_MESSAGEABLE_STEPS = 8;
/**
 * Messages passed on with SendMessage (relayReply) to each "messageable agent" still running, by agent id, waiting for
 * its next tool round. An agent not in here has ended.
 */
const inbox = new Map();

/**
 * A "messageable agent" turn (SA-279): an Agent call with `run_in_background: true`, launched as in a "background
 * agent" turn, whose agent keeps running after the turn has ended, so it can be sent a message. It writes its own log
 * under `<session>/subagents/` (with a meta file whose `requestShape` is `background`, as Claude Code 2.1.337 writes):
 * its prompt, then a Bash call every MESSAGEABLE_STEP_MS. At each tool round it takes in what was passed on to it
 * meanwhile, as Claude Code logs it there (a `queued_command` attachment, meta, whose origin is the coordinator; doc
 * section 1b), noted as `subagent-got-message`, and answers it in its next message. Two steps after its first message,
 * or after MESSAGEABLE_STEPS (QUICK_MESSAGEABLE_STEPS with "quick"), it ends with an `end_turn` reply (noted as
 * `subagent-finished`) and reports back as a "background agent" does. `subagent-running` once its log has a step.
 */
async function messageableAgentReply(started, n, quick) {
  register();
  const toolUseId = `toolu_e2e_${n}`;
  const agentId = `ae2e${sessionId.replace(/[^a-f0-9]/g, '').slice(-8)}${String(n).padStart(4, '0')}`;
  const description = 'Watch the stand-in notes';
  const prompt = 'Watch the stand-in notes until told otherwise.';
  const dir = path.join(path.dirname(logFile), sessionId, 'subagents');
  mkdirSync(dir, { recursive: true });
  const runLog = path.join(dir, `agent-${agentId}.jsonl`);
  writeFileSync(path.join(dir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description, toolUseId, spawnDepth: 1, requestShape: 'background' }));
  let parent = null;
  let k = 0;
  const sidechain = (rec) => {
    const uuid = randomUUID();
    appendFileSync(runLog, JSON.stringify({ parentUuid: parent, isSidechain: true, agentId, ...rec, uuid, timestamp: now(), userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId, version: VERSION }) + '\n');
    parent = uuid;
  };
  const message = (content, stopReason) => assistantMessage(`msg_e2e_${n}s${++k}`, content, stopReason);
  let current;
  /** A Bash step, with `say` before it in the same message; returns what logs its result. */
  const step = (say) => {
    const id = `toolu_e2e_${n}_s${k + 1}`;
    current = id;
    const call = { type: 'tool_use', id, name: 'Bash', input: { command: 'wc -l stand-in-notes.txt', description: 'Count the lines' } };
    sidechain({ type: 'assistant', message: message(say ? [{ type: 'text', text: say }, call] : [call], 'tool_use') });
    return () => sidechain({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: '3 stand-in-notes.txt' }] } });
  };
  sidechain({ type: 'user', message: { role: 'user', content: prompt } });
  let done = step();
  inbox.set(agentId, []);
  note('subagent-running', { agentId, tool: 'Bash' });
  const launched = toolCall(
    `msg_e2e_${n}a`,
    toolUseId,
    'Agent',
    { subagent_type: 'general-purpose', description, prompt, run_in_background: true },
    { type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${agentId}` }] },
    { log: { toolUseResult: { status: 'async_launched', agentId } }, out: { tool_use_result: { status: 'async_launched', agentId } } },
  );
  launched();
  // stop_task (SA-280) stops it where it is; the main session then runs a turn by itself to say so (stoppedTurn). A
  // conversation rewind that cuts its launch stops it `silent`ly (SA-421): no turn, nothing in the main log.
  let stopped = false;
  let silent = false;
  stoppable.set(agentId, (quiet) => {
    stopped = true;
    silent = !!quiet;
  });
  const wait = async () => {
    for (let waited = 0; waited < MESSAGEABLE_STEP_MS && !stopped; waited += 100) {
      await sleep(100);
    }
    return stopped;
  };
  const stop = () => {
    writeStopped(sidechain, current, path.join(dir, `agent-${agentId}.meta.json`));
    inbox.delete(agentId);
    note('subagent-stopped', { agentId, ...(silent ? { byRewind: true } : {}) });
    if (silent) return;
    queue.push({ stoppedNote: { agentId, toolUseId, description } });
    void pump();
  };
  void (async () => {
    let steps = quick ? QUICK_MESSAGEABLE_STEPS : MESSAGEABLE_STEPS;
    for (let i = 1; i < steps; i++) {
      if (await wait()) {
        return stop();
      }
      done();
      // The tool round: what was passed on meanwhile comes in after the result, as Claude Code puts it.
      const got = inbox.get(agentId).splice(0);
      for (const text of got) {
        sidechain({ type: 'attachment', attachment: { type: 'queued_command', prompt: text, source_uuid: randomUUID(), origin: { kind: 'coordinator' }, isMeta: true } });
        note('subagent-got-message', { agentId, text });
      }
      if (got.length) {
        steps = Math.min(steps, i + 2);
      }
      done = step(got.length ? `Got your message: ${got.join(' / ')}` : undefined);
    }
    if (await wait()) {
      return stop();
    }
    stoppable.delete(agentId);
    done();
    inbox.delete(agentId);
    sidechain({ type: 'assistant', message: message([{ type: 'text', text: 'The stand-in notes still have three lines.' }], 'end_turn') });
    note('subagent-finished', { agentId });
    queue.push({ handback: { agentId, toolUseId: `toolu_e2e_${n}_back` } });
    void pump();
  })();
  return closingText(started, `msg_e2e_${n}b`, ['The agent is watching the notes in the background.']);
}

/**
 * The turn Chat here sends to pass a message on to a running background subagent (SA-279): Claude calls SendMessage
 * with the agent id and the text the message names (relayPrompt in src/claudeChat.ts), and its result says it was
 * queued for that agent's next tool round, as Claude Code's does; then a one-line reply. The text goes in the agent's
 * inbox when it still runs; otherwise the result is an error. Noted as `relay`, with `to`, `message` and `delivered`.
 */
async function relayReply(started, n, text) {
  const to = /\(agent ID ([\w-]+)\)/.exec(text)?.[1] ?? '';
  const message = /<message-for-subagent>\n([\s\S]*)\n<\/message-for-subagent>$/.exec(text)?.[1] ?? '';
  const id = `toolu_e2e_${n}`;
  const running = inbox.has(to);
  const sent = toolCall(
    `msg_e2e_${n}a`,
    id,
    'SendMessage',
    { to, message, summary: 'Pass on the message' },
    { type: 'tool_result', tool_use_id: id, content: running ? `Message queued for delivery to ${to} at its next tool round.` : `No running agent named ${to}.`, is_error: !running },
  );
  if (running) {
    inbox.get(to).push(message);
  }
  sent();
  note('relay', { to, message, delivered: running });
  return closingText(started, `msg_e2e_${n}b`, ['Passed it on.']);
}

/** Lines written while a tool call ran join the turn at its result (subagentReply's hand-back, notifiedTurn), as in longToolReply. */
function absorbJoined() {
  for (const j of turn.joined ?? []) {
    const deliveryId = randomUUID();
    logRecord({ type: 'attachment', attachment: { type: 'queued_command', prompt: j.content ?? j.text, source_uuid: j.uuid, delivery_id: deliveryId, commandMode: 'prompt', timestamp: j.at, rowSource: 'local' } });
    out({ type: 'user', message: { role: 'user', content: j.content ?? j.text }, session_id: sessionId, parent_tool_use_id: null, uuid: j.uuid, timestamp: now(), isReplay: true });
    appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', operation: 'remove', timestamp: now(), sessionId, content: j.text, reason: 'absorbed_mid_turn', commandUuid: j.uuid, deliveryId }) + '\n');
    note('joined-turn', { text: j.text });
  }
}

/**
 * A subagent's report reaching the main thread, as Claude Code 2.1.336 puts it in (docs/dev/claude-stream-json.md
 * section 1a): an `enqueue`, a `queued_command` attachment whose `origin` is the peer, its replay with `isSynthetic`,
 * and a `remove`. Between turns (`ownTurn`) the text starts with "Another Claude session sent a message:". Noted as
 * `handback`.
 */
function handBack(agentId, report, handbackToolUseId, ownTurn) {
  const body = `[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n  ${report}`;
  const text = `${ownTurn ? 'Another Claude session sent a message:\n' : ''}<agent-message from="${agentId}">\n${body}\n</agent-message>`;
  const origin = { kind: 'peer', from: agentId, senderTaskId: agentId, body, handback: true, handbackReportText: report, name: 'general-purpose', handbackToolUseId };
  const uuid = randomUUID();
  const deliveryId = randomUUID();
  const at = now();
  appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: at, sessionId, content: text }) + '\n');
  logRecord({ type: 'attachment', attachment: { type: 'queued_command', prompt: text, source_uuid: uuid, delivery_id: deliveryId, commandMode: 'prompt', origin, rowSource: 'recorded', timestamp: at } });
  out({ type: 'user', message: { role: 'user', content: text }, session_id: sessionId, parent_tool_use_id: null, uuid, timestamp: at, isReplay: true, isSynthetic: true, origin });
  appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', operation: 'remove', timestamp: now(), sessionId, content: text, reason: 'absorbed_mid_turn', commandUuid: uuid, deliveryId }) + '\n');
  note('handback', { agentId });
}

/**
 * Waits before a turn begins ("starts late", SA-670) until <CLAUDE_CONFIG_DIR>/e2e-start-<session id> exists. There is no
 * `turn` yet, so an interrupt is answered and stops nothing.
 */
async function waitToStart() {
  note('turn-waiting');
  const file = path.join(process.env.CLAUDE_CONFIG_DIR ?? '', `e2e-start-${sessionId}`);
  const until = Date.now() + HOLD_MAX_MS;
  while (!existsSync(file) && Date.now() < until) {
    await sleep(50);
  }
}

async function runTurn(text, blocks, composed = false) {
  if (/\bstarts late\b/i.test(text)) {
    await waitToStart();
  }
  const n = ++turnSeq;
  const started = Date.now();
  turn = { interrupted: false };
  const content = blocks ?? text;
  const images = (blocks ?? []).filter((b) => b?.type === 'image').map((b) => ({ mediaType: b.source?.media_type, bytes: Buffer.from(b.source?.data ?? '', 'base64').length }));
  note('turn-start', { text, ...(images.length ? { images } : {}), ...(composed ? { composed } : {}) });
  if (/lingering/i.test(text)) {
    lingering = true;
  }
  ensureLog();
  await sessionStartHooks();
  const init = () => out({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model,
    permissionMode,
    tools: ['Bash', 'Edit', 'Read', 'Write'],
    slash_commands: [...SLASH_COMMANDS, ...MCP_PROMPTS.map((p) => p.name)],
    terminal_slash_commands: TERMINAL_COMMANDS,
    skills: SKILLS,
    claude_code_version: VERSION,
    cwd,
    ...(apiBilled() ? { apiKeySource: API_ACCOUNT.apiKeySource } : {}),
    // As Claude Code lists a server from --mcp-config (vault-mcp-spike.md section 3): connected, source dynamic.
    ...(MCP_CONFIG?.agentVault ? { mcp_servers: [{ name: 'agent-vault', status: 'connected', source: 'dynamic' }] } : {}),
  });
  unfinishedNotice(init);
  init();
  // A message that starts with one of the skills is logged and replayed as the command's tags, not as typed, and the
  // skill's text follows it as a meta record (doc section 1).
  const skill = !blocks && /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(text);
  const said = skill && SKILLS.includes(skill[1]) ? commandTags(skill[1], skill[2]) : content;
  const replay = (uuid) => out({ type: 'user', message: { role: 'user', content: said }, session_id: sessionId, parent_tool_use_id: null, uuid, timestamp: now(), isReplay: true });
  // "unlogged replay": the replay names a uuid the log's record does not carry, and comes before the record is
  // written, so no log read can find the prompt by its text before the replay names it (SA-195).
  const unlogged = /\bunlogged replay\b/i.test(text);
  if (unlogged) {
    replay(randomUUID());
    await sleep(150);
  }
  const uuid = logRecord({ type: 'user', message: { role: 'user', content: said }, promptId: randomUUID(), permissionMode, origin: { kind: 'human' } });
  checkpointAt(uuid);
  if (said !== content) {
    const skillText = `Base directory for this skill: ${path.join(cwd, '.claude', 'skills', skill[1])}\n\nSynthetic skill text for the e2e run.`;
    logRecord({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: skillText }] }, isMeta: true });
  }
  if (!unlogged) {
    await sleep(150);
    replay(uuid);
  }
  if (composed && /\bwith SendMessage\b/.test(text)) {
    // Checked first: the message passed on can have any script's word in it.
    await relayReply(started, n, text);
  } else if (/\bplan card\b/i.test(text)) {
    await planReply(started, n, /\bwide code\b/i.test(text));
  } else if (/\btwo questions\b/i.test(text)) {
    await twoQuestionsReply(started, n);
  } else if (/\bthree questions\b/i.test(text)) {
    await questionReply(started, n, THREE_QUESTIONS, /\bbehind a permission\b/i.test(text));
  } else if (/question/i.test(text)) {
    await questionReply(started, n);
  } else if (/\bedit file\b/i.test(text)) {
    await editReply(started, n, /\bmarkdown\b/i.test(text));
  } else if (/permission/i.test(text)) {
    await permissionReply(started, n, /slowly/i.test(text), /session/i.test(text), /remote answers/i.test(text));
  } else if (/\blong tool\b/i.test(text)) {
    await longToolReply(started, n, /\buntil released\b/i.test(text), /\bchanging a file\b/i.test(text));
  } else if (/\btodo\b/i.test(text)) {
    await todoReply(started, n, /\buntil released\b/i.test(text));
  } else if (/\bhook\b/i.test(text)) {
    await hookReply(started, n, /slowly/i.test(text));
  } else if (/\bforeground subagent\b/i.test(text)) {
    await subagentReply(
      started,
      n,
      /\bhands back\b/i.test(text),
      /\blong foreground subagent\b/i.test(text),
      /\bnested foreground subagent\b/i.test(text),
      /\bwith a type\b/i.test(text),
    );
  } else if (/\bbackground (?:agent|fork)\b/i.test(text)) {
    const asks = /\bbackground (agent|fork) that asks\b/i.exec(text)?.[1].toLowerCase();
    await backgroundAgentReply(started, n, /\buntil released\b/i.test(text), asks && (asks === 'fork' ? 'question' : 'permission'));
  } else if (/\bmessageable agent\b/i.test(text)) {
    await messageableAgentReply(started, n, /\bquick\b/i.test(text));
  } else if (/\bbackground shells\b/i.test(text)) {
    await backgroundShellsReply(started, n, /\bbackground shells that report\b/i.test(text));
  } else {
    await slowReply(started, n, /limits/i.test(text), /\bslowly\b/i.test(text), /\buntil released\b/i.test(text), /\bquick reply\b/i.test(text));
  }
  turn = undefined;
}

/** Set by a message with "lingering" in it: once stdin has closed and the last turn has ended, exit is held back. */
let lingering = false;

// ---------- stdin ----------

const queue = [];
let busy = false;
let stdinClosed = false;

/** Whether a waiting user line runs together with its neighbours: not a command or skill, nor one SessionsAI wrote itself. */
const joins = (m) => m.text !== undefined && !m.composed && !m.text.startsWith('/');

/**
 * The next turn's message: the first one waiting, with every ordinary one right behind it, as Claude Code 2.1.354 runs
 * them (docs/dev/claude-stream-json.md section 1). Their texts are joined by a line break, or their blocks put one after
 * the other when one has blocks.
 */
function nextMessage() {
  const first = queue.shift();
  const all = [first];
  while (joins(first) && queue.length && joins(queue[0])) {
    all.push(queue.shift());
  }
  if (all.length === 1) {
    return first;
  }
  const text = all.map((m) => m.text).join('\n');
  if (!all.some((m) => m.content)) {
    return { text };
  }
  const content = all.flatMap((m, i) => {
    const blocks = m.content ?? [{ type: 'text', text: m.text }];
    const last = blocks.at(-1);
    return i < all.length - 1 && last?.type === 'text' ? [...blocks.slice(0, -1), { ...last, text: `${last.text}\n` }] : blocks;
  });
  return { text, content };
}

async function pump() {
  if (busy) {
    return;
  }
  busy = true;
  while (queue.length) {
    const next = nextMessage();
    if (next.handback) {
      await handbackTurn(next.handback);
    } else if (next.stoppedNote) {
      await stoppedTurn(next.stoppedNote);
    } else if (next.shellReport) {
      await shellReportTurn(next.shellReport);
    } else if (next.notified) {
      await notifiedTurn(next.joins);
    } else {
      await runTurn(next.text, next.content, next.composed);
    }
  }
  busy = false;
  if (stdinClosed) {
    if (lingering) {
      await sleep(LINGER_MS);
    }
    note('exit', { code: 0 });
    process.exit(0);
  }
}

/** It was told to say nothing more ("never begins a turn"). */
let silent = false;

function onLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stderr.write(`stand-in claude: not JSON on stdin: ${line.slice(0, 80)}\n`);
    return;
  }
  if (silent) {
    note('unanswered', { type: msg.request?.subtype ?? msg.type });
    return;
  }
  if (msg.type === 'user') {
    const c = msg.message?.content;
    // Blocks (a message with images) are logged and replayed as they came, as Claude Code does; the text drives the turn.
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b?.text ?? '').join('') : '';
    if (turn?.toolRunning) {
      // Written while a tool call runs: it joins the running turn at the tool result (longToolReply).
      const at = now();
      appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: at, sessionId, content: text }) + '\n');
      turn.joined.push({ text, content: Array.isArray(c) ? c : undefined, uuid: randomUUID(), at });
      note('enqueued-mid-turn', { text });
      return;
    }
    if (/\bnever begins a turn\b/i.test(text)) {
      silent = true;
      note('silent', { text });
      // Stdin closing would end the process otherwise.
      setInterval(() => {}, 60_000);
      return;
    }
    if (/\bbehind a task notification\b/i.test(text)) {
      queue.push({ notified: true });
    }
    if (/\bduring a task notification\b/i.test(text)) {
      const at = now();
      appendFileSync(logFile, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: at, sessionId, content: text }) + '\n');
      queue.push({ notified: true, joins: { text, content: Array.isArray(c) ? c : undefined, uuid: randomUUID(), at } });
      void pump();
      return;
    }
    queue.push({ text, content: Array.isArray(c) ? c : undefined, composed: msg.client_composed === true });
    void pump();
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    note('interrupt');
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [] } } });
    if (turn) {
      turn.interrupted = true;
      turn.answer?.resolve(undefined);
    }
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    // Answered at once, before any turn's init and before the MCP servers connect, so with no MCP prompts, as Claude
    // Code does (section 18, SA-326).
    note('initialize');
    const commands = SLASH_COMMANDS.map((name) => ({ name, ...COMMAND_DETAILS[name] }));
    // An API-key login's account says so (SA-160); otherwise the reply is as it always was.
    const account = apiBilled() ? { account: API_ACCOUNT } : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands, agents: [], models: [], claude_code_version: VERSION, ...account } } });
    // Once the servers connect, the whole list again with their prompts under display names (SA-326).
    if (MCP_PROMPTS.length) {
      out({ type: 'system', subtype: 'commands_changed', commands: [...commands, ...MCP_PROMPTS.map((p) => p.display)], uuid: randomUUID(), session_id: sessionId });
    }
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'stop_task') {
    // Stops one running subagent and nothing else (SA-280, doc section 1b): its task events at once, then the reply,
    // which is success whatever the id. The agent writes its stopped log within 100 ms.
    const taskId = String(msg.request.task_id ?? '');
    const stop = stoppable.get(taskId);
    if (shells.has(taskId)) {
      // A background shell (SA-294).
      note('stop-task', { taskId, running: true, kind: 'shell' });
      stopShell(taskId);
    } else {
      note('stop-task', { taskId, running: !!stop });
    }
    if (stop) {
      stoppable.delete(taskId);
      out({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'killed' }, uuid: randomUUID(), session_id: sessionId });
      out({ type: 'system', subtype: 'task_notification', task_id: taskId, status: 'stopped', summary: 'Agent was stopped', uuid: randomUUID(), session_id: sessionId });
      stop();
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'rewind_files') {
    rewindFiles(msg.request_id, String(msg.request.user_message_id ?? ''), msg.request.dry_run === true);
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'rewind_conversation') {
    rewindConversation(msg.request_id, String(msg.request.target_message_uuid ?? ''), msg.request.last_seen_user_message_uuid);
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'get_settings') {
    // The shape Claude Code 2.1.357 answers with: of a file it refuses, nothing is in `sources`.
    const file = args.includes('--settings') ? args[args.indexOf('--settings') + 1] : undefined;
    const settings = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
    const refused = settings.language === 'e2e-refused';
    note('settings-asked', { refused });
    const taken = file && !refused;
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          effective: taken ? settings : {},
          sources: taken ? [{ source: 'flagSettings', settings }] : [],
          ...(refused ? { errors: [{ file, path: 'language', message: 'Synthetic: not accepted, received "e2e-refused"' }] } : {}),
        },
      },
    });
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'get_usage') {
    usageReply(msg.request_id);
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'remote_control') {
    remoteControl(msg.request_id, msg.request.enabled === true);
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'set_model') {
    // The reply shapes Claude Code gives (doc section 16): the resolved name, or an error naming the model kept.
    const asked = String(msg.request.model ?? '');
    const resolved = resolveModel(asked);
    note('model-set', { model: asked, resolved: resolved ?? null, busy: !!turn });
    if (resolved) {
      model = resolved;
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { model } } });
    } else {
      out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: `Model '${asked}' not found`, error_code: 'not_found', model } });
    }
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'apply_flag_settings') {
    // Claude Code answers with an empty success (doc section 16a). A null effortLevel puts it on the model's own default,
    // not the settings' level (2.1.336, SA-242): MODEL_DEFAULT_EFFORT here, so a chat that sends it shows.
    const settings = msg.request.settings ?? {};
    if ('effortLevel' in settings) {
      effort = settings.effortLevel ?? MODEL_DEFAULT_EFFORT;
      note('effort-set', { effort: settings.effortLevel, busy: !!turn });
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } });
  } else if (msg.type === 'control_response') {
    const r = msg.response;
    if (cancelled.has(r?.request_id)) {
      note('answer-after-cancel', { requestId: r.request_id });
    } else if (turn?.answer && r?.request_id === turn.answer.requestId) {
      turn.answer.resolve(r.response ?? {});
    } else if (turn?.first && r?.request_id === turn.first.requestId) {
      turn.first.resolve(r.response ?? {});
    } else if (agentAnswers.has(r?.request_id)) {
      const answered = agentAnswers.get(r.request_id);
      agentAnswers.delete(r.request_id);
      answered(r.response ?? {});
    }
  }
}

note('start', { args, ...(MCP_CONFIG ? { mcpConfig: MCP_CONFIG } : {}) });
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) onLine(line);
  }
});
process.stdin.on('end', () => {
  // Closing stdin does not interrupt: the running turn and any queued ones finish, then the process exits.
  stdinClosed = true;
  note('stdin-end');
  if (!busy && !silent) {
    void (lingering ? sleep(LINGER_MS) : Promise.resolve()).then(() => {
      note('exit', { code: 0 });
      process.exit(0);
    });
  }
});
