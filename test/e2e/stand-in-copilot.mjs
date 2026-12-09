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
//   anything else  a slow reply: REPLY_LINES lines, one every LINE_MS

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const REPLY_LINES = 12;
const LINE_MS = 450;
const HOLD_MS = 30_000;
const MODEL = 'copilot-stand-in';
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

/** The SKILLS as `skill list --json` lists them, each SKILL.md written first under COPILOT_HOME. */
function skillEntries() {
  const root = path.join(process.env.COPILOT_HOME ?? '', 'e2e-skills');
  // A skill added while a tab stays open (SA-404): present once a scenario writes the marker file.
  const late = existsSync(path.join(process.env.COPILOT_HOME ?? '', 'e2e-skills-late'))
    ? [{ name: 'e2e-copilot-late', source: 'project', description: 'Added while the tab stayed open.', frontmatter: '' }]
    : [];
  return [...SKILLS, ...late].map((s) => {
    const dir = path.join(root, s.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${s.name}\ndescription: ${s.description}\n${s.frontmatter}---\nSay hello.\n`);
    return { name: s.name, description: s.description, source: s.source, path: dir, enabled: s.enabled ?? true };
  });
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

note('start', { args, ...(newSession ? { newSession: true } : {}) });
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

async function slowReply(turnId, interactionId, originatingMessageId) {
  const messageId = randomUUID();
  emit('assistant.message_start', { messageId, phase: 'final_answer' }, { ephemeral: true });
  const lines = Array.from({ length: REPLY_LINES }, (_, i) => (i === REPLY_LINES - 1 ? `Line ${i + 1} of the stand-in reply. Done.` : `Line ${i + 1} of the stand-in reply.`));
  let text = '';
  for (const line of lines) {
    const chunk = (text ? '\n\n' : '') + line;
    text += chunk;
    emit('assistant.message_delta', { messageId, deltaContent: chunk }, { ephemeral: true });
    await sleep(LINE_MS);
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
  // As Copilot CLI 1.0.123 does on stdout only (SA-339): the skills loaded for the folder. The built-in one and the one
  // hidden from the user say userInvocable false; the model-only flag is in the SKILL.md alone.
  emit(
    'session.skills_loaded',
    {
      skills: skillEntries().map((s, i) => ({
        name: s.name,
        commandName: s.name,
        description: s.description,
        source: s.source,
        userInvocable: s.source !== 'builtin' && !SKILLS[i]?.frontmatter.startsWith('user-invocable: false'),
        enabled: s.enabled,
        path: s.path,
      })),
    },
    { ephemeral: true },
  );
  const messageId = randomUUID();
  emit('user.message', { content: input, transformedContent: input, messageId, delivery: 'idle', interactionId, turnId: '0' });
  emit('assistant.turn_start', { turnId: '0', interactionId, agentMode: 'interactive' });
  if (/\bedit\b/i.test(input)) {
    editCall('0', interactionId, messageId);
  }
  await slowReply('0', interactionId, messageId);
  emit('assistant.turn_end', { turnId: '0' });
  emit('assistant.idle', {}, { ephemeral: true });
  process.stdout.write(JSON.stringify({ type: 'result', timestamp: new Date().toISOString(), sessionId, exitCode: 0, usage: { premiumRequests: 1 } }) + '\n');
  note('turn-end', { how: 'completed' });
  emit('session.shutdown', { shutdownType: 'routine' });
  note('exit');
  process.exit(0);
});
