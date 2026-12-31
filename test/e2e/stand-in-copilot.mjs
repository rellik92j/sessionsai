// A stand-in for one Copilot CLI turn, `copilot --resume=<id> --output-format json --stream on [allowances]` with the
// message on stdin, for the end-to-end harness (docs/dev/e2e.md). It never calls a model: the message picks a fixed
// script, which writes the JSON lines Copilot CLI writes to stdout and appends the same records (same ids) to the
// session's events.jsonl, as Copilot CLI does. The record shapes are real (test/fixtures/copilot-stream/); every text,
// id and path is synthetic.
//
// The extension starts it only when SESSIONSAI_E2E_COPILOT names this file. It notes what happened to it in the
// JSON-lines file named by SESSIONSAI_E2E_EVENTS: `start` (with its pid and arguments), `holding` (see "hold" below), `turn-start` (with the message
// exactly as it came on stdin), `tool` (a call and whether it was allowed), `turn-end`, `exit`. Stop kills the process,
// so a stopped turn has no `turn-end` and no `exit`; its pid is gone.
//
// `help config` prints a short list of models (SA-334), and `--model=e2e-refused`, or the unlisted e2e-typed-refused
// (SA-355), fails as a model the account does not have, before the message is taken. As with Copilot CLI, the session
// stays set to it, so a later turn with no --model fails too (SA-357); a turn that passes --model writes a
// session.model_change to the log. A `--reasoning-effort=` on a turn that runs on Auto (SA-338) fails the same way,
// with Copilot CLI's plain-text refusal on stderr, noting `effort-refused`.
//
// `--additional-mcp-config @<file>` (SA-431, the agent vault server) is read and noted as `mcpConfig` on `start` and
// `runtime-start`, and its agent-vault server is reported pending, then connected, as Copilot CLI reports it. So is
// COPILOT_CUSTOM_INSTRUCTIONS_DIRS (SA-523), as `instructionsDirs`, when it is set.
//
// With no `--resume=` (New Session, Chat Here, SA-336) it starts a new session, as Copilot CLI 1.0.123 does in prompt
// mode: a new id, its session-state folder, and a `session.start` naming it (with `selectedModel`, the --model passed
// or auto) in place of `session.resume`; the `result` line names it too. A refused --model still makes the session.
//
// Scripts, picked by a word in the message:
//   "hold"         holds the message HOLD_MS before taking it (no user.message yet), noting `holding` once it waits,
//                  as a copilot still starting up has not taken its message; then plays the slow reply
//   "edit"      an apply_patch call: it runs when the arguments allow writes (--allow-tool=write or
//                  --allow-all-tools), and is declined otherwise, as Copilot CLI declines what it cannot ask about;
//                  then the slow reply
//   "todos"        two sql calls that write the session's session.db to-do list and send session.todos_changed
//                  (SA-389, todosScript), the second held TODOS_CALL_MS before it completes; then the slow reply
//   "change notes" --headless only (SA-390): makes stand-in-notes-<session id>.txt in the folder, then asks to edit it,
//                  with both whole texts as Copilot CLI sends them; the file changes when it is approved; then the
//                  slow reply
//   "run a command"  --headless only (SA-390): asks to run COMMAND (nothing is run); then the slow reply
//   "ask by a hook"  --headless only (SA-888): as "run a command", with a hook's question in place of the tool's
//   "leave the sandbox"  --headless only (SA-743): asks to run COMMAND detached (nothing is run), which with the session's
//                  sandbox on is a request to leave it; then the slow reply
//   "ask me"       --headless only (SA-746): asks FORM with ask_user, in the form version; then the slow reply. A session
//                  opened without that version has no such tool, so there it is only the slow reply
//   "start a build", "start a server"  --headless only: a command that goes on in the background, attached to Copilot CLI
//                  or detached from it, with a small real process behind it, noted as `background` with its pid; then the
//                  slow reply. It ends when <COPILOT_HOME>/e2e-finish-<session id> exists; the runtime then goes on by
//                  itself as 1.0.123 does (a system.notification and a turn nobody typed, noted as `own-turn`), and that
//                  turn's reply holds like an "until released" one when the file says "hold"
//   "start a subagent"  --headless only: a background subagent that asks to run COMMAND once the reply has ended
//   anything else  a slow reply: REPLY_LINES lines, one every LINE_MS
//   "quick reply" as well makes the slow reply of any script send a line every QUICK_LINE_MS (SA-799)
//
// A permission request the --headless runtime sends is noted as `permission-asked`, and its answer on the `tool` note.
// A `reject` with feedback is told as the user's and the turn goes on; one without ends the turn, as Copilot CLI
// 1.0.123's did. A question is noted as `question-asked`, and what came back as `question-answered` (`action`, `content`).
// Both answers' notes have `by`, who the chat says gave it (its `decisionContext`), when it says so. With the session in
// Assisted (SA-880), a request carries a judge's yes, or its no when the message has the word "risky".
//
// With "until released" in the message as well, a Chat here turn's reply (the --headless runtime) holds after
// HELD_LINES lines until <COPILOT_HOME>/e2e-release-<session id> exists or the turn is aborted, noting `reply-held` and
// `reply-released`, as the stand-in claude's held reply does (SA-470). A one-shot turn has no hold.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const REPLY_LINES = 12;
const LINE_MS = 450;
const QUICK_LINE_MS = 25;
/** The time between the lines of the reply to `text`. */
const linePace = (text) => (/\bquick reply\b/i.test(text) ? QUICK_LINE_MS : LINE_MS);
const HOLD_MS = 30_000;
/** With "until released", the Chat here runtime's reply holds after this many lines until the scenario releases it. */
const HELD_LINES = 2;
/** How long a held reply waits for its release before it goes on anyway, so a failed scenario leaves nothing held. */
const RELEASE_MAX_MS = 90_000;
const MODEL = 'copilot-stand-in';
/** What the hook of the "ask by a hook" script says. */
const HOOK_SAYS = 'This folder asks before a <merge>.';
/** What the "run a command" script asks to run. */
const COMMAND = 'echo "stand-in <command>" --the-end';
/** What the "start a build" and "start a server" scripts say they run. */
const BUILD = 'npm run e2e-build';
const SERVER = 'npm run e2e-server';
/** A background command's process ends by itself after this long, so a failed scenario leaves none. */
const BACKGROUND_MAX_MS = 120_000;
/** The "change notes" script's file, before and after. */
const NOTES_BEFORE = 'alpha\nhelo world\nomega\n';
const NOTES_AFTER = 'alpha\nhello world\nomega\n';
/** What the "ask me" script asks, as the runtime sends it. */
const FORM = {
  message: 'Three things about the notes tool.',
  requestedSchema: {
    type: 'object',
    properties: {
      storage: { type: 'string', title: 'Where should notes be kept?', description: 'You can change it later.', oneOf: [{ const: 'json', title: 'JSON file' }, { const: 'sqlite', title: 'SQLite' }], default: 'sqlite' },
      features: { type: 'array', title: 'Which features?', items: { anyOf: [{ const: 'tags', title: 'Tags' }, { const: 'search', title: 'Search' }] } },
      name: { type: 'string', title: 'What is it called?' },
    },
  },
};
/** The result of a form's call, as 1.0.129 words it: `content` for the model, `detailedContent` with the titles. */
function formResult(action, content = {}) {
  if (action === 'cancel') return { content: 'User cancelled the request.' };
  if (action !== 'accept') return { content: 'The user is not available to respond and will review your work later. Work autonomously and make good decisions.' };
  const keys = Object.keys(content);
  if (!keys.length) return { content: 'User accepted but provided no values.' };
  const labelOf = (field, v) => [...(field.oneOf ?? []), ...(field.items?.anyOf ?? [])].find((o) => o.const === v)?.title ?? String(v);
  const lines = keys.map((k) => `${FORM.requestedSchema.properties[k].title}: ${[content[k]].flat().map((v) => labelOf(FORM.requestedSchema.properties[k], v)).join(', ')}`);
  const values = keys.map((k) => `${k}=${[content[k]].flat().join(', ')}`);
  return { content: `User responded: ${keys.length > 1 ? values.join(', ') : [content[keys[0]]].flat().join(', ')}`, detailedContent: `User responded:\n${lines.join('\n')}` };
}
/** What the judge says of a request in a "risky" message. */
const JUDGE_SAYS = 'It could change <files> outside the project.';
/** Each permission mode as the log names it. */
const LOGGED_MODES = { manual: 'off', assisted: 'auto', 'allow-all': 'on' };
/** What `help config` lists under `model`. */
const HELP_MODELS = ['e2e-model-one', 'e2e-model-two', 'e2e-refused'];
/**
 * The `--model`s this "account" does not have: the turn fails at once, as Copilot CLI's did (docs/dev/copilot-chat.md).
 * e2e-typed-refused is not in HELP_MODELS: it is typed in the picker's Other model… box (SA-355).
 */
const REFUSED_MODELS = ['e2e-refused', 'e2e-typed-refused'];
/** What a session with no model recorded is set to, as Copilot CLI's own default (`auto` on the test account). */
const DEFAULT_MODEL = 'auto';

const args = process.argv.slice(2);
const resumed = (args.find((a) => a.startsWith('--resume=')) ?? '').slice('--resume='.length);
/** A turn with no --resume starts a new session (SA-336). */
const newSession = !resumed && args.includes('--output-format') && args[0] !== 'help';
const sessionId = resumed || (newSession ? randomUUID() : '');
const eventsFile = process.env.SESSIONSAI_E2E_EVENTS;
const logFile = path.join(process.env.COPILOT_HOME ?? '', 'session-state', sessionId, 'events.jsonl');
const writesAllowed = args.includes('--allow-all-tools') || args.includes('--allow-tool=write');

/**
 * The `--additional-mcp-config @<file>` the process was started with (SA-431): the agent vault server's entry, read
 * from the file as Copilot CLI reads it, so the `start` and `runtime-start` notes show what arrived. Noted as
 * `{ raw, servers, agentVault }`, or `{ raw, error }` for a value that is not `@` and a readable JSON file (a value
 * still in quotes would be one); none without the flag. No server is started.
 */
const MCP_CONFIG = (() => {
  const at = args.indexOf('--additional-mcp-config');
  if (at < 0) return undefined;
  const raw = args[at + 1] ?? '';
  try {
    if (!raw.startsWith('@')) throw new Error('not an @<file> value');
    const config = JSON.parse(readFileSync(raw.slice(1), 'utf8'));
    return { raw, servers: Object.keys(config.mcpServers ?? {}), agentVault: config.mcpServers?.['agent-vault'] };
  } catch (err) {
    return { raw, error: err.message };
  }
})();
const mcpNote = {
  ...(MCP_CONFIG ? { mcpConfig: MCP_CONFIG } : {}),
  ...(process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS === undefined ? {} : { instructionsDirs: process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS }),
};

/**
 * As Copilot CLI 1.0.123 reports a server from --additional-mcp-config once the session starts it (SA-431's probe):
 * ephemeral `session.mcp_server_status_changed` records, pending then connected, config source `user`.
 */
function mcpStatus(send) {
  if (!MCP_CONFIG?.agentVault) return;
  send('session.mcp_server_status_changed', { serverName: 'agent-vault', status: 'pending' }, { ephemeral: true });
  send('session.mcp_server_status_changed', { serverName: 'agent-vault', status: 'connected', configSource: 'user' }, { ephemeral: true });
}

/**
 * The skills this "Copilot CLI" knows (SA-339): two the `/` menu offers, and one each of what it leaves out (a skill
 * the model may not load, one hidden from the user, a disabled one, a built-in one). `frontmatter` is the SKILL.md's.
 */
const SKILLS = [
  { name: 'e2e-copilot-skill', source: 'project', description: 'Synthetic Copilot CLI skill for the e2e run.', frontmatter: '' },
  { name: 'e2e-copilot-notes', source: 'personal-agents', description: 'Synthetic personal Copilot CLI skill.', frontmatter: '' },
  { name: 'e2e-copilot-manual', source: 'project', description: 'Runs only when typed in Copilot CLI itself.', frontmatter: 'disable-model-invocation: true\n' },
  { name: 'e2e-copilot-hidden', source: 'project', description: 'Only the model loads this one.', frontmatter: 'user-invocable: false\n' },
  { name: 'e2e-copilot-disabled', source: 'project', description: 'Turned off.', frontmatter: '', enabled: false },
  { name: 'e2e-copilot-builtin', source: 'builtin', description: "One of Copilot CLI's own.", frontmatter: '' },
];

/**
 * A session.skills_loaded record's `skills`, as Copilot CLI 1.0.123 writes them. The built-in one and the one hidden from
 * the user say userInvocable false; the model-only flag is in the SKILL.md alone.
 */
const loadedSkills = (entries) =>
  entries.map((s) => ({
    name: s.name,
    commandName: s.name,
    description: s.description,
    source: s.source,
    userInvocable: s.source !== 'builtin' && !SKILLS.find((k) => k.name === s.name)?.frontmatter.startsWith('user-invocable: false'),
    enabled: s.enabled,
    path: s.path,
  }));

/** The SKILLS as `skill list --json` lists them, each SKILL.md written first: the user's own in COPILOT_HOME/skills. */
function skillEntries() {
  // A skill added while a tab stays open (SA-404): present once a scenario writes the marker file.
  const late = existsSync(path.join(process.env.COPILOT_HOME ?? '', 'e2e-skills-late'))
    ? [{ name: 'e2e-copilot-late', source: 'project', description: 'Added while the tab stayed open.', frontmatter: '' }]
    : [];
  return [...SKILLS, ...late].map((s) => {
    const dir = path.join(process.env.COPILOT_HOME ?? '', s.source.startsWith('personal') ? 'skills' : 'e2e-skills', s.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${s.name}\ndescription: ${s.description}\n${s.frontmatter}---\nSay hello.\n`);
    return { name: s.name, description: s.description, source: s.source, path: dir, enabled: s.enabled ?? true };
  });
}

/** The to-do rows the "todos" script writes, as [id, title, status], before and after its second sql call. */
const TODOS_FIRST = [
  ['pick-topic', 'Pick a topic', 'done'],
  ['draft-lines', 'Draft the lines', 'in_progress'],
  ['polish', 'Polish the wording', 'blocked'],
  ['read-aloud', 'Read it aloud', 'pending'],
];
const TODOS_SECOND = TODOS_FIRST.map(([id, title, status]) => [id, title, id === 'draft-lines' ? 'done' : id === 'polish' ? 'in_progress' : status]);
/** How long the second sql call takes after it has changed the database, so the tab's update can only come from session.todos_changed. */
const TODOS_CALL_MS = 5_000;

/** Writes the session's session.db as Copilot CLI 1.0.123 has it (test/fixtures/copilot-cli-todos/schema.sql). */
async function writeTodosDb(dir, rows) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'session.db'));
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS todos (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'done', 'blocked')), created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));" +
        'CREATE TABLE IF NOT EXISTS todo_deps (todo_id TEXT NOT NULL, depends_on TEXT NOT NULL, PRIMARY KEY (todo_id, depends_on));',
    );
    const put = db.prepare("INSERT INTO todos (id, title, status, created_at) VALUES (?, ?, ?, '2026-12-01 10:00:00') ON CONFLICT(id) DO UPDATE SET status = excluded.status");
    for (const r of rows) put.run(...r);
  } finally {
    db.close();
  }
}

/**
 * The "todos" script (SA-389), in either mode (`send` is emit or the runtime's event): an sql call that makes four
 * to-dos, then a second that changes two. Each writes session.db, then sends the ephemeral, empty
 * session.todos_changed, as Copilot CLI 1.0.123 does, before its tool.execution_complete. The second call holds its
 * completion TODOS_CALL_MS, noting `todos` (step 2, `phase: changed`, then `phase: complete`), so a tab that shows the
 * change before the completion read it on session.todos_changed, not on the log.
 */
async function todosScript(send, dir, interactionId, sid) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const call = async (step, rows, query, hold) => {
    const toolCallId = `call_sql_${step}_${randomUUID().slice(0, 6)}`;
    const args = { description: 'Track the poem to-dos', query };
    send('assistant.message', { messageId: randomUUID(), model: MODEL, providerId: 'copilot', content: '', toolRequests: [{ toolCallId, name: 'sql', arguments: args, type: 'function' }], interactionId, turnId: '0' });
    send('tool.execution_start', { toolCallId, toolName: 'sql', arguments: args, model: MODEL, turnId: '0' });
    if (hold) await wait(1_500);
    await writeTodosDb(dir, rows);
    send('session.todos_changed', {}, { ephemeral: true });
    note('todos', { step, phase: 'changed', session: sid });
    if (hold) await wait(hold);
    send('tool.execution_complete', { toolCallId, success: true, model: MODEL, interactionId, turnId: '0', result: { content: `${rows.length} row(s) changed.` }, toolTelemetry: { properties: { queryType: step === 1 ? 'INSERT' : 'UPDATE' } } });
    note('todos', { step, phase: 'complete', session: sid });
  };
  await call(1, TODOS_FIRST, 'INSERT INTO todos (id, title, status) VALUES (…);', 0);
  await call(2, TODOS_SECOND, "UPDATE todos SET status = 'done' WHERE id = 'draft-lines';", TODOS_CALL_MS);
}

function note(event, extra = {}) {
  if (eventsFile) {
    appendFileSync(eventsFile, JSON.stringify({ t: Date.now(), pid: process.pid, session: sessionId, event, ...extra }) + '\n');
  }
}

// `copilot help config` (SA-334): the model picker's list, under the `model` setting as Copilot CLI prints it. The text
// is a short synthetic one; only the shape is Copilot CLI's.
if (args[0] === 'help' && args[1] === 'config') {
  note('help', { args });
  process.stdout.write(
    [
      'Configuration Settings:',
      '',
      '  `logLevel`: log level for CLI; defaults to "default".',
      '',
      '  `model`: AI model to use for Copilot CLI; can be changed with /model command or --model flag option.',
      ...HELP_MODELS.map((m) => `    - "${m}"`),
      '',
      '  `contextTier`: context window tier for tiered-pricing models (e.g., "default" or "long_context").',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

// `copilot skill list --json` (SA-339): the `/` menu's list, as Copilot CLI 1.0.123 prints it. Each skill's folder,
// with its SKILL.md, is made under COPILOT_HOME, so the extension can read the frontmatter as it would a real one.
if (args[0] === 'skill' && args[1] === 'list') {
  note('skill-list', { args, cwd: process.cwd() });
  process.stdout.write(JSON.stringify(skillEntries(), null, 2) + '\n');
  process.exit(0);
}

if (args.includes('--headless')) {
  await runtimeMain();
  await new Promise(() => undefined);
}

note('start', { args, ...mcpNote, ...(newSession ? { newSession: true } : {}) });
if (newSession) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  writeFileSync(path.join(path.dirname(logFile), 'workspace.yaml'), `id: ${sessionId}\ncwd: ${process.cwd()}\n`);
}
if (!sessionId || (!newSession && !existsSync(logFile)) || !args.includes('--output-format')) {
  process.stdout.write(`Error: No session, task, or name matched '${sessionId}'.\n`);
  note('refused', { args });
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastId = null;

/** One record: to stdout, and to the log unless it is ephemeral (deltas and the like). */
function emit(type, data, { ephemeral = false } = {}) {
  const id = randomUUID();
  const rec = { type, data, ...(ephemeral ? { ephemeral: true } : {}), id, timestamp: new Date().toISOString(), parentId: lastId };
  if (!ephemeral) {
    appendFileSync(logFile, JSON.stringify(rec) + '\n');
    lastId = id;
  }
  process.stdout.write(JSON.stringify(rec) + '\n');
  return id;
}

async function slowReply(turnId, interactionId, originatingMessageId, pace) {
  const messageId = randomUUID();
  emit('assistant.message_start', { messageId, phase: 'final_answer' }, { ephemeral: true });
  const lines = Array.from({ length: REPLY_LINES }, (_, i) => (i === REPLY_LINES - 1 ? `Line ${i + 1} of the stand-in reply. Done.` : `Line ${i + 1} of the stand-in reply.`));
  let text = '';
  for (const line of lines) {
    const chunk = (text ? '\n\n' : '') + line;
    text += chunk;
    emit('assistant.message_delta', { messageId, deltaContent: chunk }, { ephemeral: true });
    await sleep(pace);
  }
  emit('assistant.message', { messageId, originatingMessageId, model: MODEL, providerId: 'copilot', content: text, toolRequests: [], interactionId, turnId, phase: 'final_answer' });
}

function editCall(turnId, interactionId, originatingMessageId) {
  const toolCallId = `custom_call_${randomUUID().slice(0, 8)}`;
  const patch = '*** Begin Patch\n*** Add File: stand-in.txt\n+hi\n*** End Patch\n';
  emit('assistant.message', {
    messageId: randomUUID(),
    originatingMessageId,
    model: MODEL,
    providerId: 'copilot',
    content: '',
    toolRequests: [{ toolCallId, name: 'apply_patch', arguments: patch, type: 'custom', toolTitle: 'Applying patch' }],
    interactionId,
    turnId,
  });
  emit('tool.execution_start', { toolCallId, toolName: 'apply_patch', arguments: patch, turnId, model: MODEL, toolTitle: 'Applying patch' });
  emit(
    'tool.execution_complete',
    writesAllowed
      ? { toolCallId, model: MODEL, interactionId, turnId, success: true, result: { content: 'Added 1 file(s): stand-in.txt', detailedContent: 'Added 1 file(s): stand-in.txt' } }
      : {
          toolCallId,
          model: MODEL,
          interactionId,
          turnId,
          success: false,
          error: {
            message: 'Permission denied because no interactive user response was available. Retry in an interactive session so the user can approve it, or try an alternative that does not require this permission.',
            code: 'denied',
          },
        },
  );
  note('tool', { name: 'apply_patch', allowed: writesAllowed });
}

/**
 * The model the session is set to: the log's last session.model_change, else session.start's selectedModel, else
 * DEFAULT_MODEL. Copilot CLI 1.0.122 puts it in session.resume's `selectedModel`, and a turn with no --model runs on it.
 */
function sessionModel() {
  if (!existsSync(logFile)) {
    return DEFAULT_MODEL;
  }
  let selected;
  for (const line of readFileSync(logFile, 'utf8').split('\n')) {
    try {
      const r = JSON.parse(line);
      if (r.type === 'session.model_change' && r.data?.newModel) {
        selected = r.data.newModel;
      } else if (r.type === 'session.start' && r.data?.selectedModel) {
        selected = r.data.selectedModel;
      }
    } catch {
      // Not a record.
    }
  }
  return selected ?? DEFAULT_MODEL;
}

// The model this turn runs on: the --model passed, which Copilot CLI writes to the log as a session.model_change
// (source "startup") at once, before it knows whether the account has it; else the session's own.
const model = (args.find((a) => a.startsWith('--model=')) ?? '').slice('--model='.length);
const before = sessionModel();
const resume = () =>
  emit('session.resume', { resumeTime: new Date().toISOString(), selectedModel: before, context: { cwd: process.cwd() }, alreadyInUse: false, sessionWasActive: false });
const modelChange = () => {
  if (model && model !== before) {
    emit('session.model_change', { previousModel: before, newModel: model, source: 'startup' });
  }
};
// How a turn opens: a new session's session.start (its model is the --model passed, with no model_change after it),
// else a resume and the change to a --model passed.
const opening = () => {
  if (newSession) {
    emit('session.start', {
      sessionId,
      version: 1,
      producer: 'copilot-agent',
      copilotVersion: '0.0.0-stand-in',
      startTime: new Date().toISOString(),
      selectedModel: model || DEFAULT_MODEL,
      context: { cwd: process.cwd() },
      alreadyInUse: false,
    });
  } else {
    resume();
    modelChange();
  }
};

// A model the account does not have, as Copilot CLI 1.0.122 does it (docs/dev/copilot-chat.md, SA-357): the change to it
// is written all the same, then a `session.error` naming it, exit code 1, and the message never taken (no
// user.message). The session stays set to it, so a later turn with no --model is refused the same way.
if (REFUSED_MODELS.includes(model || before)) {
  opening();
  emit('session.error', { errorType: 'query', message: `Execution failed: Model "${model || before}" is not available.` });
  note('model-refused', { model: model || before, passed: !!model });
  process.exit(1);
}

// A reasoning effort on Auto, which takes none (SA-338): Copilot CLI 1.0.123 opens the session, then prints the refusal
// as plain text on stderr and exits 1, before the message is taken. The text is Copilot CLI's wording.
const effort = (args.find((a) => a.startsWith('--reasoning-effort=')) ?? '').slice('--reasoning-effort='.length);
if (effort && (model || before) === 'auto') {
  opening();
  note('effort-refused', { effort, model: model || before });
  process.stderr.write(`Error: Model "auto" does not support reasoning effort configuration (requested: "${effort}").\n`, () => process.exit(1));
  await new Promise(() => undefined);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', async () => {
  if (/\bhold\b/i.test(input)) {
    note('holding', { text: input });
    await sleep(HOLD_MS);
  }
  note('turn-start', { text: input });
  const interactionId = randomUUID();
  opening();
  mcpStatus(emit);
  // As Copilot CLI 1.0.123 does on stdout only (SA-339): the skills loaded for the folder.
  emit('session.skills_loaded', { skills: loadedSkills(skillEntries()) }, { ephemeral: true });
  const messageId = randomUUID();
  emit('user.message', { content: input, transformedContent: input, messageId, delivery: 'idle', interactionId, turnId: '0' });
  emit('assistant.turn_start', { turnId: '0', interactionId, agentMode: 'interactive' });
  if (/\bedit\b/i.test(input)) {
    editCall('0', interactionId, messageId);
  }
  if (/\btodos\b/i.test(input)) {
    await todosScript(emit, path.dirname(logFile), interactionId, sessionId);
  }
  await slowReply('0', interactionId, messageId, linePace(input));
  emit('assistant.turn_end', { turnId: '0' });
  emit('assistant.idle', {}, { ephemeral: true });
  process.stdout.write(JSON.stringify({ type: 'result', timestamp: new Date().toISOString(), sessionId, exitCode: 0, usage: { premiumRequests: 1 } }) + '\n');
  note('turn-end', { how: 'completed' });
  emit('session.shutdown', { shutdownType: 'routine' });
  note('exit');
  process.exit(0);
});

/**
 * A session's permission mode, as 1.0.129 keeps it (docs/dev/copilot-chat.md, "The session's permission mode"): a resume
 * brings back the log's last one, and `clearResumeEscalation` puts the open session in `manual`, noted as
 * `permission-mode-cleared`, with no record in the log. While COPILOT_HOME/e2e-mode-stays.txt exists it doesn't have
 * that call. `setMode` (SA-880) is noted as `permission-mode-set` and writes a change to the log; while
 * COPILOT_HOME/e2e-assisted-refused.txt exists it refuses `assisted`, as it does for a policy.
 */
function permissionMode(home) {
  let mode = 'manual';
  return {
    asks: () => mode !== 'allow-all',
    /**
     * What a request carries of the judge, for the message `text`: in `assisted` it says yes, but no when the message has
     * the word "risky", and it doesn't look at a request to leave the sandbox. As in 1.0.129, `hostAutoApprovalAllowed`
     * is true whatever it says.
     */
    judged(request, text) {
      const verdict = (assistedApprovalAssessment, canAcceptAssistedApproval = false) => ({ assistedApprovalAssessment, approvalPolicy: { hostAutoApprovalAllowed: true, canAcceptAssistedApproval } });
      if (mode !== 'assisted') return verdict({ status: 'not-run', reason: 'inactive' });
      if (request.requestSandboxBypass) return verdict({ status: 'excluded', reason: 'sandbox-bypass' });
      if (/\brisky\b/i.test(text)) return verdict({ status: 'completed', recommendation: 'requireApproval', rationale: JUDGE_SAYS });
      return verdict({ status: 'completed', recommendation: 'approve' }, true);
    },
    opened(log) {
      const last = log.split('\n').findLast((l) => l.includes('"type":"session.permissions_changed"'));
      const logged = last && JSON.parse(last).data.allowAllPermissionMode;
      mode = { on: 'allow-all', auto: 'assisted' }[logged] ?? 'manual';
    },
    /** The result of a request about the mode, undefined for any other; `record` writes to the log. */
    answer(method, p, record) {
      if (method === 'session.permissions.getMode') return { mode };
      if (method === 'session.permissions.configure') return { success: true };
      if (method === 'session.permissions.setMode') {
        const refused = p.mode === 'assisted' && existsSync(path.join(home, 'e2e-assisted-refused.txt'));
        note('permission-mode-set', { from: mode, to: p.mode, refused });
        if (refused) return { success: false, mode };
        if (p.mode !== mode) {
          record('session.permissions_changed', { previousAllowAllPermissions: mode === 'allow-all', allowAllPermissions: p.mode === 'allow-all', previousAllowAllPermissionMode: LOGGED_MODES[mode], allowAllPermissionMode: LOGGED_MODES[p.mode] });
          mode = p.mode;
        }
        return { success: true, mode };
      }
      if (method !== 'session.permissions.clearResumeEscalation' || existsSync(path.join(home, 'e2e-mode-stays.txt'))) return undefined;
      note('permission-mode-cleared', { from: mode });
      mode = 'manual';
      return { success: true };
    },
  };
}

/**
 * A session's sandbox, as 1.0.123 has it (docs/dev/copilot-chat.md, "The sandbox"): `user.settings.get` gives what
 * COPILOT_HOME/settings.json says of it, read again each time, and the session has the one its client passes, which is not
 * in its log. While COPILOT_HOME/e2e-sandbox-stays-off.txt exists it is told, and stays off.
 */
function sessionSandbox(home) {
  let config = { enabled: false };
  const passed = (p) => existsSync(path.join(home, 'e2e-sandbox-stays-off.txt')) ? undefined : p.permissions?.sandbox;
  return {
    on: () => config.enabled,
    opened(p) {
      config = passed(p) ?? { enabled: false };
    },
    updated(p) {
      config = passed(p) ?? config;
    },
    /** The result of a request about the sandbox or the settings, undefined for any other. */
    answer(method) {
      if (method === 'session.sandbox.getState') return { config, configSource: config.enabled ? 'user_enabled' : 'never_configured' };
      if (method === 'sandbox.getHostSupport') return { supported: true, capabilities: [] };
      if (method !== 'user.settings.get') return undefined;
      const defaults = { enabled: false, addCurrentWorkingDirectory: true, allowBypass: true, auth: { git: true, gh: true }, userPolicy: { network: { allowOutbound: true, allowLocalNetwork: true } } };
      let value;
      try {
        value = JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8')).sandbox;
      } catch {
        // No file, or a broken one: the defaults, with no word about it.
      }
      // So it is for a value of the wrong type.
      const set = !!value && ['boolean', 'undefined'].includes(typeof value.enabled);
      return { settings: { sandbox: { value: set ? value : defaults, default: defaults, isDefault: !set } } };
    },
  };
}

/**
 * The long-lived mode (SA-395): `copilot --headless --no-auto-update --stdio`, Copilot CLI's SDK runtime, as Chat here
 * drives it. JSON-RPC with Content-Length framing on stdin and stdout. It answers `connect` with protocol version 4, or
 * the number in COPILOT_HOME/e2e-runtime-protocol.txt (a scenario writes it to make the chat fall back to a process per
 * message); `session.resume`, `session.create`, `session.model.switchTo`, `session.send`, `session.abort`,
 * `session.detach`, `runtime.shutdown`, the chat's permission answers, `session.options.update`, `user.settings.get` (only
 * the sandbox), and the folder's trust: `isTrusted` says yes unless COPILOT_HOME/e2e-folder-untrusted.txt exists,
 * `addSessionTrusted` trusts it for this process, and `addTrusted` for good, in COPILOT_HOME/e2e-trusted-folders.txt.
 * It also answers for the session's permission mode (permissionMode), and asks about no tool call in `allow-all`, and for
 * its sandbox (sessionSandbox).
 * A session has the skills its options give it, as 1.0.123's has: every one with `enableConfigDiscovery`, else the built-in
 * ones and, with `skills.directories`, the user's own, as `custom`. Records go out as `session.event`
 * notifications and to the session's events.jsonl, as in prompt mode, with the same scripts ("hold", "edit") and
 * the ones that ask ("change notes", "run a command", "leave the sandbox", "ask me").
 *
 * Notes: `runtime-start` (once per process), then per message `start` with `runtime: true` and `args` written as the
 * per-message flags the turn's requests amount to (`--resume=<id>` when the turn resumed the session, `--model=` and
 * `--reasoning-effort=` when it set them), so the scenarios read both modes alike, and `model`, the model the turn runs
 * on, `options`, the options below the session has by then, and `sandbox`, whether it is in the sandbox; `skill` for each skill the message names (`loaded`: whether
 * the session has it), `folder-trusted` (`how`, `path`) for the two calls above; `turn-start`, `tool` (allowed: the
 * chat's answer to the write's permission request), `turn-end` for a turn that ran to its end, `aborted` for one
 * session.abort ended, `model-refused`, and `exit` when the runtime is shut down. A killed runtime notes nothing more.
 */
async function runtimeMain() {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const home = process.env.COPILOT_HOME ?? '';
  const protocolFile = path.join(home, 'e2e-runtime-protocol.txt');
  const protocolVersion = existsSync(protocolFile) ? Number(readFileSync(protocolFile, 'utf8').trim()) : 4;
  note('runtime-start', { args, protocolVersion, ...mcpNote });
  /** The servers connect at the session's first send, as 1.0.123's do (lazily). */
  let mcpStarted = false;
  let sid = '';
  let file = '';
  let last = null;
  /** What the next turn's `start` note says it was set up with. */
  let pending = [];
  /** The model the session is on, as this process set it. */
  let current;
  /** The options that follow the folder's trust, as the session was opened with them and updated since. */
  let options = {};
  const setOptions = (p) => {
    options.enableConfigDiscovery = p.enableConfigDiscovery ?? options.enableConfigDiscovery ?? false;
    for (const group of ['hooks', 'tools', 'skills', 'agents']) options[group] = { ...options[group], ...p[group] };
  };
  const sessionSkills = () =>
    skillEntries().flatMap((s) => (options.enableConfigDiscovery || s.source === 'builtin' ? [s] : options.skills?.directories?.length && s.source !== 'project' ? [{ ...s, source: 'custom' }] : []));
  let sessionTrusted = false;
  const trustedList = path.join(home, 'e2e-trusted-folders.txt');
  const listed = () => (existsSync(trustedList) ? readFileSync(trustedList, 'utf8').split('\n') : []);
  const permissions = permissionMode(home);
  /** The message of the turn that runs, which decides what the judge says. */
  let message = '';
  const sandbox = sessionSandbox(home);
  let aborted = false;
  let turn = null;
  const begin = (running) => {
    const mine = running.finally(() => {
      if (turn === mine) turn = null;
    });
    turn = mine;
  };
  const answers = new Map();
  /** The forms waiting for an answer, by request id, and whether the session was opened with them. */
  const forms = new Map();
  let asksForms = false;
  const write = (msg) => {
    const body = JSON.stringify(msg);
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  const event = (type, data, { ephemeral = false, agentId } = {}) => {
    const id = randomUUID();
    const rec = { type, data, ...(ephemeral ? { ephemeral: true } : {}), ...(agentId ? { agentId } : {}), id, timestamp: new Date().toISOString(), parentId: last };
    if (!ephemeral && file) {
      appendFileSync(file, JSON.stringify(rec) + '\n');
      last = id;
    }
    write({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: sid, event: rec } });
    return id;
  };
  const modelOfLog = () => {
    let selected;
    for (const line of existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []) {
      try {
        const r = JSON.parse(line);
        if (r.type === 'session.model_change' && r.data?.newModel) {
          selected = r.data.newModel;
        } else if (r.type === 'session.start' && r.data?.selectedModel) {
          selected = r.data.selectedModel;
        }
      } catch {
        // Not a record.
      }
    }
    return selected ?? DEFAULT_MODEL;
  };
  // The runtime holds the session it resumed or made with an `inuse.<pid>.lock` in its folder until it lets go (SA-407),
  // as Copilot CLI's does. A killed runtime leaves its lock, naming a pid that is gone.
  let lock = '';
  const holdSession = () => {
    lock = path.join(path.dirname(file), `inuse.${process.pid}.lock`);
    writeFileSync(lock, String(process.pid));
  };
  const letGo = () => {
    if (lock) {
      rmSync(lock, { force: true });
      lock = '';
    }
  };
  process.on('exit', letGo);
  const ask = (kind, extra, agentId) =>
    new Promise((resolve) => {
      const requestId = randomUUID();
      answers.set(requestId, resolve);
      note('permission-asked', { kind, requestId, session: sid, ...(agentId ? { agentId } : {}) });
      event('permission.requested', { requestId, permissionRequest: { kind, ...extra }, ...permissions.judged(extra, message) }, { agentId });
    }).then((answer) => {
      const { kind: said, feedback } = answer;
      event('permission.completed', { requestId: answer.requestId, toolCallId: extra.toolCallId, result: { kind: COMPLETED[said] ?? said, ...(feedback ? { feedback } : {}) } }, { agentId });
      return answer;
    });
  /** What runs or ran in the background, as `session.tasks.list` gives it, and how each is ended. */
  const tasks = [];
  const enders = new Map();
  const running = () => tasks.filter((t) => t.status === 'running');
  const tasksChanged = () => event('session.background_tasks_changed', {}, { ephemeral: true });
  const endTask = (task, status) => {
    if (task.status !== 'running') return false;
    task.status = status;
    task.completedAt = new Date().toISOString();
    enders.get(task.id)?.(status);
    tasksChanged();
    return true;
  };
  /** An abort ends the subagents, and during a reply the attached commands as well, which then leave the list. */
  const abortTasks = (inReply) => {
    for (const t of running()) {
      if (t.type === 'agent' || (inReply && t.attachmentMode === 'attached')) {
        endTask(t, 'cancelled');
        if (t.type === 'shell') tasks.splice(tasks.indexOf(t), 1);
      }
    }
  };
  const startCommand = (interactionId, command, detached) => {
    const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${BACKGROUND_MAX_MS})`], { detached, stdio: 'ignore', windowsHide: true });
    child.unref();
    const task = { type: 'shell', id: String(tasks.length), description: 'Runs in the background', command, status: 'running', attachmentMode: detached ? 'detached' : 'attached', executionMode: 'background', pid: child.pid, startedAt: new Date().toISOString() };
    tasks.push(task);
    enders.set(task.id, () => child.kill());
    note('background', { id: task.id, pid: child.pid, command, detached, session: sid });
    const toolCallId = `custom_call_${randomUUID().slice(0, 8)}`;
    const args = { command, description: task.description, mode: 'async', ...(detached ? { detach: true } : {}) };
    event('assistant.message', { messageId: randomUUID(), model: MODEL, content: '', toolRequests: [{ toolCallId, name: 'powershell', arguments: args, type: 'function' }], interactionId, turnId: '0' });
    event('tool.execution_start', { toolCallId, toolName: 'powershell', arguments: args, turnId: '0' });
    tasksChanged();
    event('tool.execution_complete', { toolCallId, success: true, result: { content: `<command started in background with shellId: ${task.id}>` } });
    const finish = path.join(home, `e2e-finish-${sid}`);
    const timer = setInterval(() => {
      if (task.status !== 'running') {
        clearInterval(timer);
      } else if (existsSync(finish)) {
        clearInterval(timer);
        const hold = readFileSync(finish, 'utf8').includes('hold');
        rmSync(finish, { force: true });
        endTask(task, 'completed');
        if (!turn) begin(ownTurn(task, hold));
      }
    }, 100);
  };
  /** The subagent only asks once the reply has ended, so its card is one of its own. */
  const startSubagent = (interactionId) => {
    const id = randomUUID();
    const toolCallId = `custom_call_${randomUUID().slice(0, 8)}`;
    const args = { name: 'e2e-review', agent_type: 'general-purpose', description: 'Review the e2e docs', prompt: 'Review them.', mode: 'background' };
    const task = { type: 'agent', id, toolCallId, displayName: 'General', description: args.description, status: 'running', agentType: args.agent_type, prompt: args.prompt, executionMode: 'background' };
    tasks.push(task);
    event('assistant.message', { messageId: randomUUID(), model: MODEL, content: '', toolRequests: [{ toolCallId, name: 'task', arguments: args, type: 'function' }], interactionId, turnId: '0' });
    event('tool.execution_start', { toolCallId, toolName: 'task', arguments: args, turnId: '0' });
    event('subagent.started', { toolCallId, agentName: args.agent_type, agentDisplayName: task.displayName, agentDescription: args.description, executionMode: 'background' }, { agentId: id });
    tasksChanged();
    event('tool.execution_complete', { toolCallId, success: true, result: { content: 'Agent started in background.' } });
    let open;
    enders.set(id, (status) => {
      // As 1.0.123 closes the question of a subagent it stops: an answer that comes later finds nothing.
      if (open && answers.delete(open.requestId)) event('permission.completed', { requestId: open.requestId, result: { kind: 'cancelled', reason: 'subagent_cancelled' } }, { agentId: id });
      event('subagent.completed', { toolCallId, agentName: args.agent_type, ...(status === 'cancelled' ? { cancelled: true } : {}) }, { agentId: id });
    });
    void (async () => {
      while (turn) await pause(50);
      if (task.status !== 'running') return;
      // Its brief, which is not a message of the user's.
      event('user.message', { content: args.prompt, source: `agent-${sid}` }, { agentId: id });
      const request = { fullCommandText: COMMAND, intention: 'Print a line', commands: [{ identifier: 'echo', readOnly: true }], possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: true, toolCallId: `sub_call_${randomUUID().slice(0, 8)}` };
      const asked = ask('shell', request, id);
      open = { requestId: [...answers.keys()].at(-1) };
      const answer = await asked;
      note('tool', { name: 'powershell', agentId: id, allowed: answer.kind === 'approve-once', answer: answer.kind, by: answer.by, session: sid });
      endTask(task, 'completed');
      if (!turn && !running().length) event('session.idle', { mode: 'interactive' }, { ephemeral: true });
    })();
  };
  process.on('exit', () => {
    for (const t of running()) if (t.attachmentMode === 'attached') enders.get(t.id)?.();
  });
  /** The main agent is done; `session.idle` waits for what runs in the background. */
  const goIdle = (data = {}) => {
    event('assistant.idle', data, { ephemeral: true });
    if (!running().length) event('session.idle', { ...data, mode: 'interactive' }, { ephemeral: true });
  };
  /** What permission.completed says of each answer. */
  const COMPLETED = { 'approve-once': 'approved', reject: 'denied-interactively-by-user', 'user-not-available': 'denied-no-approval-rule-and-could-not-request-from-user' };
  /**
   * One tool call that asks first: its request and start records, the permission request, and its result. Resolves to
   * false when the answer, or a session.abort while it waited, ended the turn.
   */
  const askedCall = async (interactionId, name, args, kind, request, done) => {
    const toolCallId = `custom_call_${randomUUID().slice(0, 8)}`;
    event('assistant.message', { messageId: randomUUID(), model: MODEL, content: '', toolRequests: [{ toolCallId, name, arguments: args, type: typeof args === 'string' ? 'custom' : 'function' }], interactionId, turnId: '0' });
    event('tool.execution_start', { toolCallId, toolName: name, arguments: args, turnId: '0' });
    const answer = permissions.asks() ? await ask(kind, { toolCallId, ...request }) : { kind: 'approve-once' };
    // A hook's question is answered in words of its own, and in no others.
    if (kind === 'hook') answer.kind = { approved: 'approve-once', 'denied-interactively-by-user': 'reject', 'user-not-available': 'user-not-available' }[answer.kind] ?? `not for a hook: ${answer.kind}`;
    const allowed = answer.kind === 'approve-once';
    const complete = (rest) => event('tool.execution_complete', { toolCallId, ...rest });
    if (allowed) {
      complete({ success: true, result: { content: done() } });
    } else if (answer.kind === 'reject') {
      // As 1.0.123 does: `denied` with feedback, and the turn goes on; `rejected` with none, and it ends.
      const { feedback } = answer;
      complete({ success: false, error: { message: `The user rejected this tool call.${feedback ? ` User feedback: ${feedback}` : ''}`, code: feedback ? 'denied' : 'rejected' } });
    } else {
      complete({ success: false, error: { message: 'Permission denied and could not request permission from user.', code: 'denied' } });
    }
    note('tool', { name, allowed, answer: answer.kind, feedback: answer.feedback, interactive: answer.approvedInteractively, by: answer.by, session: sid });
    if (aborted || (answer.kind === 'reject' && !answer.feedback)) {
      endAborted(true);
      return false;
    }
    return true;
  };
  /**
   * The "ask me" script: an ask_user call that waits for the form's answer. Resolves to false when a session.abort ended it,
   * which closes the form as cancelled and leaves the call without a result.
   */
  const askForm = async (interactionId) => {
    const toolCallId = `custom_call_${randomUUID().slice(0, 8)}`;
    const requestId = randomUUID();
    event('assistant.message', { messageId: randomUUID(), model: MODEL, content: '', toolRequests: [{ toolCallId, name: 'ask_user', arguments: FORM, type: 'function', toolTitle: 'Asking user' }], interactionId, turnId: '0' });
    event('tool.execution_start', { toolCallId, toolName: 'ask_user', arguments: FORM, turnId: '0', toolTitle: 'Asking user' });
    const answered = new Promise((resolve) => forms.set(requestId, resolve));
    note('question-asked', { requestId, session: sid });
    event('elicitation.requested', { requestId, ...FORM, toolCallId }, { ephemeral: true });
    const { action, content, byAbort, by } = await answered;
    event('elicitation.completed', { requestId, action, ...(content ? { content } : {}) }, { ephemeral: true });
    if (byAbort) {
      endAborted(true);
      return false;
    }
    note('question-answered', { action, content, by, session: sid });
    event('tool.execution_complete', { toolCallId, success: true, interactionId, turnId: '0', result: formResult(action, content) });
    return true;
  };
  /**
   * Holds the reply of an "until released" turn (SA-470) until <COPILOT_HOME>/e2e-release-<session id> exists, or the
   * turn is aborted, which ends the hold at once. Noted as `reply-held`, then `reply-released` when the file was taken
   * (it is removed, so a later held turn waits for its own), or `hold-timed-out` after RELEASE_MAX_MS. Stop It Now kills
   * the runtime, which ends the hold with it.
   */
  const holdUntilReleased = async () => {
    note('reply-held', { session: sid });
    const release = path.join(home, `e2e-release-${sid}`);
    const until = Date.now() + RELEASE_MAX_MS;
    while (!aborted) {
      if (existsSync(release)) {
        rmSync(release, { force: true });
        note('reply-released', { session: sid });
        return;
      }
      if (Date.now() > until) {
        note('hold-timed-out', { session: sid });
        return;
      }
      await pause(50);
    }
  };
  const endAborted = (taken) => {
    event('abort', { reason: 'user_initiated' });
    // Before the message is taken no reply runs yet, so the commands go on.
    abortTasks(taken);
    goIdle({ aborted: true });
    note('aborted', { taken, session: sid });
  };

  /** What 1.0.123 does by itself once a background command has ended while the main agent was idle. */
  async function ownTurn(task, hold) {
    aborted = false;
    note('own-turn', { task: task.id, session: sid });
    const interactionId = randomUUID();
    event('system.notification', { content: `<system_notification>\nShell command "${task.description}" (shellId: ${task.id}) has completed successfully.\n</system_notification>`, kind: { type: 'shell_completed', shellId: task.id, exitCode: 0, description: task.description } });
    const toolCallId = `custom_call_${randomUUID().slice(0, 8)}`;
    event('assistant.message', { messageId: randomUUID(), content: '', toolRequests: [{ toolCallId, name: 'read_powershell', arguments: { shellId: task.id, delay: 0 }, type: 'function' }], interactionId });
    event('tool.execution_start', { toolCallId, toolName: 'read_powershell', arguments: { shellId: task.id, delay: 0 } });
    event('tool.execution_complete', { toolCallId, success: true, result: { content: 'done' } });
    event('assistant.turn_start', { turnId: '0', interactionId, agentMode: 'interactive' });
    const messageId = randomUUID();
    event('assistant.message_start', { messageId, phase: 'final_answer' }, { ephemeral: true });
    const text = `Stand-in: ${task.command} has ended.`;
    event('assistant.message_delta', { messageId, deltaContent: text }, { ephemeral: true });
    if (hold) await holdUntilReleased();
    await pause(LINE_MS);
    if (aborted) {
      endAborted(true);
      return;
    }
    event('assistant.message', { messageId, model: MODEL, content: text, toolRequests: [], interactionId, turnId: '0', phase: 'final_answer' });
    event('assistant.turn_end', { turnId: '0' });
    goIdle();
    note('own-turn-end', { session: sid });
  }

  async function runTurn(prompt) {
    message = prompt;
    const model = current?.model ?? modelOfLog();
    const flags = [...pending.filter((a) => a.startsWith('--resume=')), '--output-format', 'json', '--stream', 'on', ...pending.filter((a) => !a.startsWith('--resume='))];
    note('start', { args: flags, runtime: true, model, options, sandbox: sandbox.on(), session: sid, ...mcpNote, ...(pending.newSession ? { newSession: true } : {}) });
    pending = [];
    if (!mcpStarted) {
      mcpStarted = true;
      mcpStatus(event);
    }
    aborted = false;
    if (REFUSED_MODELS.includes(model)) {
      event('session.error', { errorType: 'query', message: `Execution failed: Model "${model}" is not available.` });
      note('model-refused', { model, passed: flags.some((a) => a.startsWith('--model=')), session: sid });
      goIdle();
      return;
    }
    if (/\bhold\b/i.test(prompt)) {
      note('holding', { text: prompt, session: sid });
      for (let t = 0; t < HOLD_MS && !aborted; t += 100) {
        await pause(100);
      }
    }
    if (aborted) {
      endAborted(false);
      return;
    }
    note('turn-start', { text: prompt, session: sid });
    const interactionId = randomUUID();
    const skills = sessionSkills();
    event('session.skills_loaded', { skills: loadedSkills(skills) }, { ephemeral: true });
    for (const [, name] of prompt.matchAll(/(?:^|\s)\/(e2e-[\w-]+)/g)) {
      note('skill', { name, loaded: skills.some((s) => s.name === name && s.enabled), session: sid });
    }
    event('user.message', { content: prompt, transformedContent: prompt, messageId: randomUUID(), delivery: 'idle', interactionId, turnId: '0' });
    event('assistant.turn_start', { turnId: '0', interactionId, agentMode: 'interactive' });
    if (/\bedit\b/i.test(prompt)) {
      const patch = '*** Begin Patch\n*** Add File: stand-in.txt\n+hi\n*** End Patch\n';
      const fileName = path.join(process.cwd(), 'stand-in.txt');
      const spelled = fileName.replace(/\\/g, '/').replace(/^\//, '');
      const request = {
        intention: 'Create file',
        fileName,
        diff: `\ndiff --git a/${spelled} b/${spelled}\ncreate file mode 100644\nindex 0000000..0000000\n--- a/dev/null\n+++ b/${spelled}\ncopilot:whole-file-v1\n@@ -1,0 +1,1 @@\n+hi\n\n`,
        newFileContents: 'hi\n',
        canOfferSessionApproval: true,
        fileEdits: [{ after: { path: fileName, content: 'hi\n' } }],
      };
      if (!(await askedCall(interactionId, 'apply_patch', patch, 'write', request, () => 'Added 1 file(s): stand-in.txt'))) {
        return;
      }
    }
    if (/\bchange notes\b/i.test(prompt)) {
      const name = `stand-in-notes-${sid}.txt`;
      const fileName = path.join(process.cwd(), name);
      writeFileSync(fileName, NOTES_BEFORE);
      // 1.0.123's diff has the whole path, with forward slashes.
      const spelled = fileName.replace(/\\/g, '/').replace(/^\//, '');
      const patch = `*** Begin Patch\n*** Update File: ${name}\n@@\n-helo world\n+hello world\n*** End Patch\n`;
      const request = {
        intention: 'Update file',
        fileName,
        diff: `\ndiff --git a/${spelled} b/${spelled}\nindex 0000000..0000000 100644\n--- a/${spelled}\n+++ b/${spelled}\n@@ -1,4 +1,4 @@\n alpha\n-helo world\n+hello world\n omega\n \n`,
        newFileContents: NOTES_AFTER,
        canOfferSessionApproval: true,
        fileEdits: [{ before: { path: fileName, content: NOTES_BEFORE }, after: { path: fileName, content: NOTES_AFTER } }],
      };
      const done = () => {
        writeFileSync(fileName, NOTES_AFTER);
        return `Modified 1 file(s): ${name}`;
      };
      if (!(await askedCall(interactionId, 'apply_patch', patch, 'write', request, done))) {
        return;
      }
    }
    if (/\brun a command\b/i.test(prompt)) {
      const request = { fullCommandText: COMMAND, intention: 'Print a line', commands: [{ identifier: 'echo', readOnly: true }], possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: true };
      if (!(await askedCall(interactionId, 'powershell', { command: COMMAND, description: 'Print a line' }, 'shell', request, () => 'stand-in <command> --the-end'))) {
        return;
      }
    }
    if (/\bask by a hook\b/i.test(prompt)) {
      const args = { command: COMMAND, description: 'Print a line' };
      if (!(await askedCall(interactionId, 'powershell', args, 'hook', { toolName: 'powershell', toolArgs: args, hookMessage: HOOK_SAYS }, () => 'stand-in <command> --the-end'))) {
        return;
      }
    }
    if (/\bask me\b/i.test(prompt) && asksForms && !(await askForm(interactionId))) {
      return;
    }
    if (/\bleave the sandbox\b/i.test(prompt)) {
      // As 1.0.123 asks for a detached command: with the sandbox on it can only run outside it.
      const leaves = sandbox.on() ? { requestSandboxBypass: true, requestSandboxBypassReason: 'Detached commands cannot run inside the sandbox.' } : {};
      const request = { fullCommandText: COMMAND, intention: 'Print a line', commands: [{ identifier: 'echo', readOnly: true }], possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: true, ...leaves };
      if (!(await askedCall(interactionId, 'powershell', { command: COMMAND, description: 'Print a line', mode: 'async', detach: true }, 'shell', request, () => 'started'))) {
        return;
      }
    }
    if (/\bstart a build\b/i.test(prompt)) {
      startCommand(interactionId, BUILD, false);
    }
    if (/\bstart a server\b/i.test(prompt)) {
      startCommand(interactionId, SERVER, true);
    }
    if (/\bstart a subagent\b/i.test(prompt)) {
      startSubagent(interactionId);
    }
    if (/\btodos\b/i.test(prompt)) {
      await todosScript(event, path.dirname(file), interactionId, sid);
    }
    const replyId = randomUUID();
    event('assistant.message_start', { messageId: replyId, phase: 'final_answer' }, { ephemeral: true });
    let text = '';
    for (let i = 0; i < REPLY_LINES; i++) {
      if (aborted) {
        endAborted(true);
        return;
      }
      const chunk = (text ? '\n\n' : '') + (i === REPLY_LINES - 1 ? `Line ${i + 1} of the stand-in reply. Done.` : `Line ${i + 1} of the stand-in reply.`);
      text += chunk;
      event('assistant.message_delta', { messageId: replyId, deltaContent: chunk }, { ephemeral: true });
      await pause(linePace(prompt));
      if (i === HELD_LINES - 1 && /\buntil released\b/i.test(prompt)) {
        await holdUntilReleased();
      }
    }
    event('assistant.message', { messageId: replyId, model: MODEL, providerId: 'copilot', content: text, toolRequests: [], interactionId, turnId: '0', phase: 'final_answer' });
    event('assistant.turn_end', { turnId: '0' });
    goIdle();
    note('turn-end', { how: 'completed', session: sid });
  }

  function handle(msg) {
    const p = msg.params ?? {};
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (message, code = -32603) => write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    switch (msg.method) {
      case 'connect':
        return reply({ ok: true, protocolVersion, version: '0.0.0-stand-in' });
      case 'session.resume': {
        if (!/^[\w.-]+$/.test(p.sessionId ?? '') || !existsSync(path.join(home, 'session-state', p.sessionId, 'events.jsonl'))) {
          return fail(`Session not found for sessionId: ${p.sessionId}`);
        }
        sid = p.sessionId;
        asksForms = p.requestElicitation === true && p.askUserVariant === 'elicitation';
        file = path.join(home, 'session-state', sid, 'events.jsonl');
        const before = modelOfLog();
        permissions.opened(readFileSync(file, 'utf8'));
        sandbox.opened(p);
        current = { model: before };
        options = {};
        setOptions(p);
        pending = [`--resume=${sid}`];
        holdSession();
        event('session.resume', { resumeTime: new Date().toISOString(), selectedModel: before, context: { cwd: process.cwd() }, alreadyInUse: false });
        return reply({ sessionId: sid, modelState: { modelId: before } });
      }
      case 'session.create': {
        sid = p.sessionId || randomUUID();
        asksForms = p.requestElicitation === true && p.askUserVariant === 'elicitation';
        file = path.join(home, 'session-state', sid, 'events.jsonl');
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(path.join(path.dirname(file), 'workspace.yaml'), `id: ${sid}\ncwd: ${process.cwd()}\n`);
        current = { model: p.model || DEFAULT_MODEL };
        pending = [...(p.model ? [`--model=${p.model}`] : []), ...(p.inference?.reasoningEffort ? [`--reasoning-effort=${p.inference.reasoningEffort}`] : [])];
        pending.newSession = true;
        sandbox.opened(p);
        options = {};
        setOptions(p);
        holdSession();
        event('session.start', { sessionId: sid, version: 1, producer: 'copilot-agent', copilotVersion: '0.0.0-stand-in', startTime: new Date().toISOString(), selectedModel: current.model, context: { cwd: process.cwd() } });
        return reply({ sessionId: sid });
      }
      case 'session.model.switchTo': {
        const before = current?.model ?? modelOfLog();
        // Auto takes no effort level: the runtime applies the switch and drops the level, as 1.0.123 did.
        const effort = p.modelId === 'auto' ? undefined : p.reasoningEffort;
        event('session.model_change', { previousModel: before, newModel: p.modelId, reasoningEffort: effort ?? null, source: 'sdk' });
        current = { model: p.modelId };
        pending.push(`--model=${p.modelId}`, ...(effort ? [`--reasoning-effort=${effort}`] : []));
        return reply({ status: 'applied', modelId: p.modelId, modelState: { modelId: p.modelId, ...(effort ? { reasoningEffort: effort } : {}) } });
      }
      case 'session.send':
        reply({ messageId: randomUUID() });
        // One that comes during a turn waits for it, as in 1.0.123.
        begin(Promise.resolve(turn).then(() => runTurn(String(p.prompt ?? ''))));
        return undefined;
      case 'session.abort':
        if (!turn) {
          event('abort', { reason: 'user_initiated' });
          abortTasks(false);
          goIdle({ aborted: true });
          return reply({ success: true });
        }
        aborted = true;
        abortTasks(false);
        // A request still waiting ends with the turn.
        for (const [requestId, resolve] of answers) {
          answers.delete(requestId);
          resolve({ kind: 'reject', requestId });
        }
        for (const [requestId, resolve] of forms) {
          forms.delete(requestId);
          resolve({ action: 'cancel', byAbort: true });
        }
        return reply({ success: true });
      case 'session.tasks.list':
        return reply({ tasks });
      case 'session.tasks.cancel': {
        const task = tasks.find((t) => t.id === p.id);
        const cancelled = !!task && endTask(task, 'cancelled');
        note('task-cancelled', { id: p.id, cancelled, session: sid });
        return reply({ cancelled });
      }
      case 'session.permissions.handlePendingPermissionRequest': {
        const resolve = answers.get(p.requestId);
        answers.delete(p.requestId);
        resolve?.({ ...p.result, requestId: p.requestId, by: p.decisionContext?.source });
        return reply({ success: !!resolve });
      }
      case 'session.ui.handlePendingElicitation': {
        const resolve = forms.get(p.requestId);
        forms.delete(p.requestId);
        resolve?.({ ...p.result, by: p.decisionContext?.source });
        return reply({ success: !!resolve });
      }
      case 'session.permissions.folderTrust.isTrusted':
        return reply({ trusted: sessionTrusted || !existsSync(path.join(home, 'e2e-folder-untrusted.txt')) || listed().includes(p.path) });
      case 'session.permissions.folderTrust.addSessionTrusted':
        sessionTrusted = true;
        note('folder-trusted', { how: 'session', path: p.path, session: sid });
        return reply({ success: true });
      case 'session.permissions.folderTrust.addTrusted':
        appendFileSync(trustedList, `${p.path}\n`);
        note('folder-trusted', { how: 'remember', path: p.path, session: sid });
        return reply({ success: true });
      case 'session.options.update':
        setOptions(p);
        sandbox.updated(p);
        return reply({ success: true });
      case 'session.detach':
        if (file) {
          event('session.shutdown', { shutdownType: 'routine' });
        }
        letGo();
        return reply({ success: true });
      case 'runtime.shutdown':
        reply(null);
        note('exit', { session: sid });
        setTimeout(() => process.exit(0), 50);
        return undefined;
      default: {
        const answer = permissions.answer(msg.method, p, event) ?? sandbox.answer(msg.method);
        return answer ? reply(answer) : fail(`Unhandled method ${msg.method}`, -32601);
      }
    }
  }

  let buf = Buffer.alloc(0);
  process.stdin.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const head = buf.indexOf('\r\n\r\n');
      if (head < 0) {
        return;
      }
      const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, head).toString())?.[1]);
      if (buf.length < head + 4 + len) {
        return;
      }
      const msg = JSON.parse(buf.subarray(head + 4, head + 4 + len).toString());
      buf = buf.subarray(head + 4 + len);
      if (msg.method && msg.id !== undefined) {
        handle(msg);
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
