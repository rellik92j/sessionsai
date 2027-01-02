// The transcript area: reading a session as a chat. Tool rows, the tool-call switch and jump to latest, the pills and
// cards for mid-turn prompts, other sessions' messages and subagent runs, opening from a search, the details panel,
// what each prompt cost, a log that grows while its tab is open, and the tab's own zoom. See docs/dev/e2e.md for how to
// add a scenario.
//
// Each scenario's session is a log built here from real Claude Code record shapes and synthetic text (`log`, and `files`
// for a subagent's own log), written before VS Code starts. The ones that watch a log grow append to it through the
// `Log` that built it.

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assert, checkTooltipAccessibility, checkTooltipFocus, checkTooltipHover, copied, events, frameWith, holdNextPageLoad, tooltipDelay, tooltipState, logPath, loseNextWebviewFocus, MARKDOWN_PREVIEW, markdownPreviewOpen, openCommandPalette, openTranscript, resetWorkbench, scrolledWebviews, sidebar, tab, textDiffOriginal, textDiffShows, transcript, waitFor, waitForKeyboard, withEditorAssociations } from '../harness.mjs';
import { runCommand } from './vault.mjs';

// ---------- building logs ----------

const FILLER_PARAGRAPHS = 60;

/** Paragraphs of filler, so a message is tall enough to scroll. */
const filler = (n = FILLER_PARAGRAPHS) => Array.from({ length: n }, (_, i) => `Filler paragraph ${i + 1} of this reply, only there to make the page tall.`).join('\n\n');

/** One synthetic Claude Code log, built record by record; `sec` is seconds after the session's start. */
class Log {
  constructor({ id, cwd }) {
    this.id = id;
    this.cwd = cwd;
    this.start = Date.now() - 30 * 3600 * 1000;
    this.lines = [];
    this.n = 0;
    this.last = null;
    this.msgs = 0;
    this.tools = 0;
  }

  uuid() {
    return `${this.id.slice(0, 8)}-0000-4000-8000-${String(++this.n).padStart(12, '0')}`;
  }

  /** The common fields every record carries, chained to the one before it unless `parent` says otherwise. */
  base(sec, parent) {
    const uuid = this.uuid();
    const rec = {
      parentUuid: parent === undefined ? this.last : parent,
      isSidechain: false,
      uuid,
      timestamp: new Date(this.start + sec * 1000).toISOString(),
      userType: 'external',
      entrypoint: 'cli',
      cwd: this.cwd,
      sessionId: this.id,
      version: '2.1.332',
      gitBranch: 'main',
    };
    return rec;
  }

  push(rec) {
    this.lines.push(JSON.stringify(rec));
    this.last = rec.uuid;
    return rec;
  }

  user(sec, text, extra = {}) {
    return this.push({ ...this.base(sec), type: 'user', message: { role: 'user', content: text }, ...extra });
  }

  /** An assistant record. `content` is an array of parts; `out` is the request's output tokens, which set its cost. */
  assistant(sec, content, { out = 100, parent, model = 'claude-opus-5-5', usage } = {}) {
    const message = {
      id: `msg_e2e_${++this.msgs}`,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: usage ?? { input_tokens: 1000, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    return this.push({ ...this.base(sec, parent), type: 'assistant', message });
  }

  text(sec, text, opts) {
    return this.assistant(sec, [{ type: 'text', text }], opts);
  }

  /** A tool call: returns its id, to answer with `result`. */
  tool(sec, name, input, opts) {
    const id = `toolu_e2e_${++this.tools}`;
    this.assistant(sec, [{ type: 'tool_use', id, name, input }], opts);
    return id;
  }

  result(sec, toolId, content, { isError = false, extra = {} } = {}) {
    return this.push({
      ...this.base(sec),
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: toolId, type: 'tool_result', content, is_error: isError }] },
      ...extra,
    });
  }

  /** An attachment record, as Claude Code logs a prompt typed mid-turn. */
  attachment(sec, attachment) {
    return this.push({ ...this.base(sec), type: 'attachment', attachment: { ...attachment, timestamp: new Date(this.start + sec * 1000).toISOString() } });
  }

  text_() {
    return this.lines.join('\n') + '\n';
  }

  /** Records added to the log file of a running session; returns once they are written. */
  flush(s, from) {
    appendFileSync(logPath(s, this.id), this.lines.slice(from).join('\n') + '\n');
  }
}

/** Logs by session id, so a scenario that appends carries on from the log it started with. */
const logs = new Map();
const logOf = (info, build) => {
  const log = new Log(info);
  build(log);
  logs.set(info.id, log);
  return log.text_();
};

/** A 2x2 PNG, for the prompt images scenario. */
const PROMPT_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
/** Prompts with an image each in the image cache scenario: more than the 60 the page keeps. */
const IMAGE_CACHE_PROMPTS = 64;
/**
 * That PNG with 19 MB of zeros after its end, which a browser ignores: under the 20 MB the extension sends, and about
 * 26.6 M characters as a data: URI, so two of them are over the page's 48 M-character cap. Made when first asked for.
 */
let largePng;
const LARGE_PNG_DATA = () => (largePng ??= Buffer.concat([Buffer.from(PROMPT_PNG, 'base64'), Buffer.alloc(19 * 1024 * 1024)]).toString('base64'));

// ---------- reading what is on the page ----------

const page = (ctx) => transcript(ctx);
const text = async (ctx, selector) => (await page(ctx)).$$eval(selector, (els) => els.map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()));
const count = async (ctx, selector) => (await page(ctx)).$$eval(selector, (els) => els.length);
// The conversation scrolls in <body>, not the window (SA-291). <body> carries the tab's zoom, so its scrollTop is in
// the zoomed page's pixels; these read and set it in the window's.
/** How far the conversation is scrolled, in the window's pixels. */
const scrolledBy = async (ctx) => (await page(ctx)).evaluate(() => document.body.scrollTop * (Number(document.body.style.zoom) || 1));
/** Scrolls the conversation alone (not VS Code's box around it) to `y` in the window's pixels, or to its end with 'end'. */
const scrollPage = async (ctx, y) =>
  (await page(ctx)).evaluate((y) => {
    const b = document.body;
    b.scrollTop = y === 'end' ? b.scrollHeight : y / (Number(b.style.zoom) || 1);
  }, y);
/** Distance from the bottom of the conversation, and whether the element is in the window. */
const fromBottom = async (ctx) => (await page(ctx)).evaluate(() => (document.body.scrollHeight - document.body.scrollTop - document.body.clientHeight) * (Number(document.body.style.zoom) || 1));
/** The thumbnails with their image drawn, by their index on the page. */
const loadedThumbs = async (ctx) =>
  (await page(ctx)).$$eval('.prompt-image[data-image]', (els) => els.flatMap((el, i) => (el.classList.contains('loaded') ? [i] : [])));
/** Scrolls the conversation alone so the nth thumbnail is in the middle of the window. */
const scrollToThumb = async (ctx, nth) =>
  (await page(ctx)).$$eval('.prompt-image[data-image]', (els, i) => {
    const r = els[i].getBoundingClientRect();
    const b = document.body;
    b.scrollTop += (r.top - window.innerHeight / 2) / (Number(b.style.zoom) || 1);
  }, nth);
const inView = async (ctx, selector, nth = 0) =>
  (await page(ctx)).$$eval(selector, (els, i) => {
    const r = els[i]?.getBoundingClientRect();
    return !!r && r.bottom > 0 && r.top < window.innerHeight;
  }, nth);

// ---------- tool rows ----------

/** A session with an edit, a command that worked and one that failed. */
function toolsLog(cwd, log, prompt) {
  log.user(0, prompt);
  log.text(5, 'Looking at the config.');
  const edit = log.tool(10, 'Edit', { file_path: path.join(cwd, 'src', 'app.ts'), old_string: 'const mode = "slow";', new_string: 'const mode = "fast";' });
  log.result(12, edit, 'The file src/app.ts has been updated.');
  const test = log.tool(20, 'Bash', { command: 'npm test', description: 'Run the tests' });
  log.result(25, test, '12 passing\nall checks done');
  const lint = log.tool(30, 'Bash', { command: 'npm run lint', description: 'Lint the sources' });
  log.result(35, lint, 'lint failed: unexpected token on line 3', { isError: true });
  log.text(40, 'Two of the three steps worked.');
}

const TOOLS_PROMPT = 'E2E transcript tool rows';
const HIDE_PROMPT = 'E2E transcript hide tool calls';
const EDITED_PROMPT = 'E2E transcript edit the user changed';

/**
 * An Edit the user changed before allowing it: the tool call keeps Claude's proposal ("goodbye world"), and only the
 * result's toolUseResult has what ran ("farewell world"), as docs/dev/claude-stream-json.md section 6b describes.
 */
function editedLog(cwd, log) {
  const file = path.join(cwd, 'greet.txt');
  log.user(0, EDITED_PROMPT);
  const edit = log.tool(5, 'Edit', { file_path: file, old_string: 'helo world', new_string: 'goodbye world', replace_all: false });
  log.result(9, edit, `The file ${file} has been updated successfully.  The user modified your proposed changes before accepting them. .`, {
    extra: {
      toolUseResult: {
        filePath: file,
        oldString: 'helo world\n',
        newString: 'farewell world\n',
        originalFile: 'helo world\nsecond line\n',
        structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ['-helo world', '+farewell world', ' second line'] }],
        userModified: true,
        replaceAll: false,
        contentNotInModelContext: true,
      },
    },
  });
  log.text(12, 'The greeting is changed.');
}

const PATCH_PROMPT = 'E2E transcript edit with line numbers';
const WRITE_PROMPT = 'E2E transcript write rows';

// ---------- a logged question ----------

const QUESTION_PREVIEW_PROMPT = 'E2E transcript question with a preview';
const SIGN_QUESTION = 'Which layout should the shop sign use?';
const SIGN_PREVIEW = '+--------------------+\n|   THE CORNER SHOP  |\n+--------------------+';
const SIGN_NOTES = 'Make the frame a little thicker';

/**
 * An AskUserQuestion whose picked option had a preview, answered with notes: the result's toolUseResult carries both in
 * `annotations`, keyed by the question, as test/fixtures/claude-code/ask-user-question-preview.jsonl does.
 */
function questionPreviewLog(log) {
  log.user(0, QUESTION_PREVIEW_PROMPT);
  log.text(4, 'One choice before I start.');
  const questions = [
    {
      question: SIGN_QUESTION,
      header: 'Sign',
      multiSelect: false,
      options: [
        { label: 'Boxed', description: 'A frame around the name', preview: SIGN_PREVIEW },
        { label: 'Plain', description: 'Just the name' },
      ],
    },
  ];
  const ask = log.tool(6, 'AskUserQuestion', { questions });
  log.result(20, ask, `The user answered: "${SIGN_QUESTION}"="Boxed" selected preview:\n${SIGN_PREVIEW} notes: ${SIGN_NOTES}. Read the answers carefully.`, {
    extra: { toolUseResult: { questions, answers: { [SIGN_QUESTION]: 'Boxed' }, annotations: { [SIGN_QUESTION]: { preview: SIGN_PREVIEW, notes: SIGN_NOTES } } } },
  });
  log.text(24, 'A boxed sign with a thicker frame it is.');
}

const QUESTION_UNANSWERED_PROMPT = 'E2E transcript question left unanswered';

/**
 * An AskUserQuestion answered in part: one option picked, one question skipped (`[No preference]`, with Claude Code's
 * `unanswered: "skipped"`), one with `[No preference]` alone, and one dismissed, as
 * test/fixtures/claude-code/ask-user-question-unanswered.jsonl has them.
 */
function questionUnansweredLog(log) {
  log.user(0, QUESTION_UNANSWERED_PROMPT);
  const option = (label) => ({ label, description: label });
  const questions = [
    { question: 'Which wood for the shed?', header: 'Wood', multiSelect: false, options: [option('Oak'), option('Pine')] },
    { question: 'Which roof?', header: 'Roof', multiSelect: false, options: [option('Flat'), option('Pitched')] },
    { question: 'Which gutter?', header: 'Gutter', multiSelect: false, options: [option('Metal'), option('Plastic')] },
    { question: 'Which floor?', header: 'Floor', multiSelect: false, options: [option('Slab'), option('Boards')] },
  ];
  const ask = log.tool(6, 'AskUserQuestion', { questions });
  const answers = { 'Which wood for the shed?': 'Oak', 'Which roof?': '[No preference]', 'Which gutter?': '[No preference]', 'Which floor?': '[User dismissed the question]' };
  const annotations = { 'Which roof?': { unanswered: 'skipped' }, 'Which floor?': { unanswered: 'dismissed' } };
  log.result(
    20,
    ask,
    'The user answered: "Which wood for the shed?"="Oak", "Which floor?"="[User dismissed the question]". Read the answers carefully. The user skipped question 2, question 3; a skip is not a yes.',
    { extra: { toolUseResult: { questions, answers, annotations } } },
  );
  log.text(24, 'Oak it is; I will pick the rest.');
}

const QUESTION_ENDINGS_PROMPT = 'E2E transcript questions that ended other ways';
const BENCH_REPLY = 'Whichever is cheaper, but it must seat four';
const PATH_REPLY = 'Ask me about the gate too';

/**
 * Three AskUserQuestion calls that ended the other ways Claude Code 2.1.336 records, as
 * test/fixtures/claude-code/ask-user-question-endings.jsonl has them: text typed instead of picking (`response`), a
 * request for more questions with one answer so far (`followUp`), and a card that went idle after 120 s with one
 * option selected (`afkTimeoutMs`).
 */
function questionEndingsLog(log) {
  log.user(0, QUESTION_ENDINGS_PROMPT);
  const option = (label) => ({ label, description: label });
  const bench = [{ question: 'Which bench?', header: 'Bench', multiSelect: false, options: [option('Cedar'), option('Teak')] }];
  const typed = log.tool(4, 'AskUserQuestion', { questions: bench });
  log.result(8, typed, `The user responded: ${BENCH_REPLY}`, { extra: { toolUseResult: { questions: bench, answers: {}, response: BENCH_REPLY } } });
  const path = [{ question: 'Which path?', header: 'Path', multiSelect: false, options: [option('Gravel'), option('Slabs')] }];
  const more = log.tool(10, 'AskUserQuestion', { questions: path });
  log.result(
    14,
    more,
    `The user asked for more questions before you proceed. So far they answered: "Which path?"="Gravel". They also wrote: "${PATH_REPLY}". Call AskUserQuestion again with follow-up questions that build on these answers (do not repeat these); do not start the task yet.`,
    { extra: { toolUseResult: { questions: path, answers: { 'Which path?': 'Gravel' }, response: PATH_REPLY, followUp: true } } },
  );
  const pond = [
    { question: 'Which pond?', header: 'Pond', multiSelect: false, options: [option('Small'), option('Large')] },
    { question: 'Which fish?', header: 'Fish', multiSelect: false, options: [option('Goldfish'), option('Koi')] },
  ];
  const idle = log.tool(16, 'AskUserQuestion', { questions: pond });
  log.result(
    20,
    idle,
    'No response after 120s — the user may be away from keyboard. Proceed using your best judgment based on the context so far; you can re-ask this question later if it\'s still relevant.\n\nBefore going idle the user had selected: "Which pond?"="Small".',
    { extra: { toolUseResult: { questions: pond, answers: { 'Which pond?': 'Small' }, afkTimeoutMs: 120000 } } },
  );
  log.text(24, 'A small pond, then; I will pick the fish.');
}

// ---------- logged plans ----------

const PLAN_PROMPT = 'E2E transcript plan cards';
const PLAN_NOTE = 'Call it hello, not greet.';
const PLAN_REJECTED = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n";

/**
 * Two ExitPlanMode calls, as test/fixtures/claude-code/exit-plan-mode.jsonl has them: one the user rejected at the
 * terminal with a note, then one approved, after which Claude Code logs the session's mode (`permission-mode`).
 */
function planLog(cwd, log) {
  const planFile = path.join(cwd, 'a-plan.md');
  log.user(0, PLAN_PROMPT);
  const first = log.tool(4, 'ExitPlanMode', { plan: '# Greeting\n\n1. Add a **greet** function.', planFilePath: planFile });
  log.result(10, first, PLAN_REJECTED + PLAN_NOTE, {
    isError: true,
    extra: { toolUseResult: `Error: ${PLAN_REJECTED}${PLAN_NOTE}`, toolDenialKind: 'user-rejected', userFeedback: PLAN_NOTE, permissionDecision: { decision: 'reject', source: 'user_reject' } },
  });
  const plan = '# Greeting\n\n1. Add a **hello** function.\n2. Test it.';
  const second = log.tool(14, 'ExitPlanMode', { plan, planFilePath: planFile });
  log.result(20, second, `User has approved your plan. You can now start coding.\n\n## Approved Plan:\n${plan}`, { extra: { toolUseResult: { plan, isAgent: false, filePath: planFile } } });
  log.lines.push(JSON.stringify({ type: 'permission-mode', permissionMode: 'auto', sessionId: log.id }));
  const bash = log.tool(24, 'Bash', { command: 'npm test', description: 'Run the tests' });
  log.result(26, bash, '1 passing');
  log.text(30, 'The hello function is in.');
}

/**
 * Two Edits whose results log a structuredPatch (docs/dev/claude-stream-json.md section 20): one with two hunks deep in
 * the file, and one long enough to clip. Neither has an originalFile, as for a file of 10,000 characters or more.
 */
function patchLog(cwd, log, prompt = PATCH_PROMPT) {
  const file = path.join(cwd, 'src', 'server.ts');
  log.user(0, prompt);
  const edit = log.tool(5, 'Edit', { file_path: file, old_string: '  const port = 3000;', new_string: '  const port = Number(process.env.PORT ?? 3000);', replace_all: false });
  log.result(8, edit, `The file ${file} has been updated successfully.`, {
    extra: {
      toolUseResult: {
        filePath: file,
        oldString: '  const port = 3000;',
        newString: '  const port = Number(process.env.PORT ?? 3000);',
        originalFile: null,
        structuredPatch: [
          { oldStart: 41, oldLines: 7, newStart: 41, newLines: 7, lines: [' export function start() {', '   const app = createApp();', '   app.use(logger());', '-  const port = 3000;', '+  const port = Number(process.env.PORT ?? 3000);', '   app.listen(port);', '   return app;', ' }'] },
          { oldStart: 120, oldLines: 3, newStart: 120, newLines: 4, lines: [' // Routes', '+app.get(\'/health\', ok);', ' app.get(\'/users\', listUsers);', ' app.get(\'/orders\', listOrders);'] },
        ],
        userModified: false,
        replaceAll: false,
      },
    },
  });
  const body = Array.from({ length: 240 }, (_, i) => `export const value${i} = ${i};`);
  const big = log.tool(12, 'Edit', { file_path: path.join(cwd, 'src', 'values.ts'), old_string: 'export {};', new_string: body.join('\n'), replace_all: false });
  log.result(15, big, 'The file src/values.ts has been updated successfully.', {
    extra: { toolUseResult: { filePath: path.join(cwd, 'src', 'values.ts'), originalFile: null, structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 240, lines: ['-export {};', ...body.map((l) => `+${l}`)] }], userModified: false, replaceAll: false } },
  });
  log.text(20, 'The port comes from the environment now.');
}

const NOTES = '# Release notes\n\n- Faster start-up\n- A health check\n';

/** A Write that created a file (`type: "create"`, an empty structuredPatch) and one that overwrote it (`type: "update"`). */
function writeLog(cwd, log, prompt = WRITE_PROMPT) {
  const file = path.join(cwd, 'NOTES.md');
  log.user(0, prompt);
  const create = log.tool(5, 'Write', { file_path: file, content: NOTES });
  log.result(8, create, `File created successfully at: ${file}`, { extra: { toolUseResult: { type: 'create', filePath: file, content: NOTES, structuredPatch: [], originalFile: null } } });
  const after = NOTES.replace('- A health check', '- A /health check');
  const overwrite = log.tool(12, 'Write', { file_path: file, content: after });
  log.result(15, overwrite, `The file ${file} has been updated successfully.`, {
    extra: {
      toolUseResult: {
        type: 'update',
        filePath: file,
        content: after,
        structuredPatch: [{ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [' # Release notes', ' ', ' - Faster start-up', '-- A health check', '+- A /health check'] }],
        originalFile: NOTES,
      },
    },
  });
  log.text(20, 'The notes are written.');
}

const EDIT_DIFF_PROMPT = 'E2E transcript open an edit in the diff editor';
const EDIT_DIFF_MD_PROMPT = 'E2E transcript open a markdown edit in the diff editor';
const EDIT_DIFF_AGAIN_PROMPT = 'E2E transcript open diffs beside the transcript';
const APP_BEFORE = 'export const name = "app";\nconst port = 3000;\n// a line far from the change\nexport {};\n';

/**
 * Two Edits of one file that is not on disk, in no repository: the first logs the file before it (`originalFile`), the
 * second does not, as for a file of 10,000 characters or more (docs/dev/claude-stream-json.md section 20).
 */
function editDiffLog(cwd, log, prompt = EDIT_DIFF_PROMPT) {
  const file = path.join(cwd, 'gone', 'app.ts');
  log.user(0, prompt);
  const first = log.tool(5, 'Edit', { file_path: file, old_string: 'const port = 3000;', new_string: 'const port = 8080;', replace_all: false });
  log.result(8, first, `The file ${file} has been updated successfully.`, {
    extra: {
      toolUseResult: {
        filePath: file,
        oldString: 'const port = 3000;',
        newString: 'const port = 8080;',
        originalFile: APP_BEFORE,
        structuredPatch: [{ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [' export const name = "app";', '-const port = 3000;', '+const port = 8080;', ' // a line far from the change', ' export {};'] }],
        userModified: false,
        replaceAll: false,
      },
    },
  });
  const second = log.tool(12, 'Edit', { file_path: file, old_string: 'export const name = "app";', new_string: 'export const name = "server";', replace_all: false });
  log.result(15, second, `The file ${file} has been updated successfully.`, {
    extra: {
      toolUseResult: {
        filePath: file,
        oldString: 'export const name = "app";',
        newString: 'export const name = "server";',
        originalFile: null,
        structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ['-export const name = "app";', '+export const name = "server";', ' const port = 8080;'] }],
        userModified: false,
        replaceAll: false,
      },
    },
  });
  log.text(20, 'The app is renamed and listens on 8080.');
}

// ---------- a file's whole change in the session (SA-169) ----------

const SESSION_EDITS_PROMPT = 'E2E transcript the whole change of an edited file';
const SESSION_EDITS_NEW_PROMPT = 'E2E transcript the whole change of a new file';
const SESSION_EDITS_FALLBACK_PROMPT = 'E2E transcript the session edits with no file before';

/** Opens Session details and clicks Show this session's edits on the changed file named `name`. */
async function showSessionEdits(ctx, name) {
  if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
  await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
  const row = (await page(ctx)).locator('details[data-section="changed"] li.has-actions', { hasText: name });
  await waitFor(`the changed file ${name}`, async () => (await row.count()) === 1);
  // The row's actions show while it is hovered.
  await row.hover();
  await row.locator('button[data-cmd="showEdits"]').click();
}

// ---------- every file's whole change in one multi-file diff (SA-171) ----------

const REVIEW_ALL_PROMPT = 'E2E transcript review all changes';
const GUIDE_BEFORE = '# Guide\n\nhelo world\n';

/**
 * A session that changed three files, none on disk and none in a repository: app.ts twice (editDiffLog), a markdown
 * guide once with the file before logged, and server.ts once with no file before (a file of 10,000 characters or more).
 */
function reviewAllLog(cwd, log) {
  editDiffLog(cwd, log, REVIEW_ALL_PROMPT);
  const guide = path.join(cwd, 'gone', 'docs', 'guide.md');
  const edit = log.tool(25, 'Edit', { file_path: guide, old_string: 'helo world', new_string: 'hello world', replace_all: false });
  log.result(28, edit, `The file ${guide} has been updated successfully.`, {
    extra: {
      toolUseResult: {
        filePath: guide,
        oldString: 'helo world',
        newString: 'hello world',
        originalFile: GUIDE_BEFORE,
        structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' # Guide', ' ', '-helo world', '+hello world'] }],
        userModified: false,
        replaceAll: false,
      },
    },
  });
  const server = path.join(cwd, 'gone', 'server.ts');
  const big = log.tool(32, 'Edit', { file_path: server, old_string: '  const port = 3000;', new_string: '  const port = 8080;', replace_all: false });
  log.result(35, big, `The file ${server} has been updated successfully.`, {
    extra: {
      toolUseResult: {
        filePath: server,
        oldString: '  const port = 3000;',
        newString: '  const port = 8080;',
        originalFile: null,
        structuredPatch: [{ oldStart: 41, oldLines: 3, newStart: 41, newLines: 3, lines: ['   app.use(logger());', '-  const port = 3000;', '+  const port = 8080;', '   app.listen(port);'] }],
        userModified: false,
        replaceAll: false,
      },
    },
  });
  log.text(40, 'The guide and the server are updated too.');
}

/** The text of every code editor in the window, spaces as spaces: Monaco draws them as no-break spaces. */
const editorText = (pg) => pg.evaluate(() => [...document.querySelectorAll('.monaco-editor .view-lines')].map((e) => e.textContent || '').join('\n').replace(/ /g, ' '));

// ---------- search ----------

const NEEDLE = 'zephyrquartz';
const MARKED_WORD = 'quillmarten';
const SEARCH_PROMPT = 'E2E transcript opened from a search';

function searchLog(log) {
  log.user(0, SEARCH_PROMPT);
  log.text(5, `The ${NEEDLE} loader runs first.\n\n${filler(40)}`);
  const lookup = log.tool(10, 'Bash', { command: `grep -r ${NEEDLE} src` });
  log.result(12, lookup, `src/loader.ts: ${NEEDLE}`);
  log.user(20, `Where is ${NEEDLE} configured?`);
  log.text(25, `It is configured in ${NEEDLE}.json, next to the loader.\n\n${filler(40)}`);
  log.user(40, 'Thanks, that covers it.');
  log.text(45, 'Glad to help.');
}

const MARKED_PROMPT = 'E2E transcript growing under a search';

function markedLog(log) {
  log.user(0, MARKED_PROMPT);
  log.text(5, `The ${MARKED_WORD} loader runs first.\n\n${filler(40)}`);
  log.user(20, 'And then?');
  log.text(25, `Then ${MARKED_WORD} reads its file, and ${MARKED_WORD} closes it.`);
}

// ---------- special messages ----------

const MID_TURN = 'Also check the docs when you are done.';
const SPECIAL_PROMPT = 'E2E transcript special messages';
const RUN_PROMPT = 'E2E transcript subagent run';
const FORK_RUN_PROMPT = 'E2E transcript run copied into a fork';
const AGENT = 'a1e2e2e2e2e2e2e2e';

function specialLog(log) {
  log.user(0, SPECIAL_PROMPT);
  const run = log.tool(5, 'Bash', { command: 'npm run build' });
  // Typed while Claude was working: logged as a queued command, folded into the running turn.
  log.attachment(8, { type: 'queued_command', prompt: MID_TURN, commandMode: 'prompt', origin: { kind: 'human' }, source_uuid: log.uuid(), delivery_id: log.uuid() });
  log.result(10, run, 'built in 2s');
  log.text(15, 'The build finished.');
  // Another session's message, between turns.
  log.push({
    ...log.base(60),
    type: 'user',
    isMeta: true,
    message: { role: 'user', content: '<cross-session-message from-name="Docs Lead">Can you link the notes from the README?</cross-session-message>' },
  });
}

/** The call of the subagent whose log is `runFiles`, `at` seconds in, and its result 50 seconds later. */
function runCall(log, at) {
  const call = log.tool(at, 'Agent', { subagent_type: 'release-checker', description: 'Check the release', prompt: 'Check that the release is ready to ship and report back.' });
  log.result(at + 50, call, [{ type: 'text', text: 'The release is ready.' }, { type: 'text', text: `agentId: ${AGENT} (use SendMessage with to: '${AGENT}' to continue this agent)` }], {
    extra: { toolUseResult: { status: 'completed', agentId: AGENT, agentType: 'release-checker' } },
  });
}

function runLog(log, prompt = RUN_PROMPT) {
  log.user(0, prompt);
  log.text(5, 'A subagent checks the release first.');
  runCall(log, 10);
  log.text(65, 'The checker is done.');
}

/** The subagent's own log, beside the session's, in the layout Claude Code writes. */
function runFiles({ id, cwd }, last = {}, more = {}) {
  const side = (n, rec) => JSON.stringify({ isSidechain: true, agentId: AGENT, sessionId: id, cwd, uuid: `${AGENT}-${n}`, timestamp: new Date(Date.now() - 29 * 3600 * 1000 + n * 1000).toISOString(), ...rec });
  const lines = [
    side(1, { type: 'user', message: { role: 'user', content: 'Check that the release is ready to ship and report back.' } }),
    side(2, {
      type: 'assistant',
      effort: 'high',
      message: { id: 'msg_e2e_run1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Checked every item on the release list.' }], usage: { input_tokens: 500, output_tokens: 40 }, ...last },
    }),
  ];
  const meta = { agentType: 'release-checker', description: 'Check the release', toolUseId: 'toolu_e2e_1', spawnDepth: 1, finished: true, ...more };
  return {
    [`${id}/subagents/agent-${AGENT}.jsonl`]: lines.join('\n') + '\n',
    [`${id}/subagents/agent-${AGENT}.meta.json`]: JSON.stringify(meta),
  };
}

// ---------- background agents that hadn't finished (SA-896) ----------

const UNFINISHED_PROMPT = 'E2E transcript agents that had not finished';
const UNFINISHED_NAMES = ['Check the release', 'Draft the <notes>', 'Review every page of the guide for links that no longer resolve'];

/** Three agents launched in the background, then Claude Code's notice about them and a prompt. Only the first has a log (runFiles). */
function unfinishedLog(log) {
  const ids = [AGENT, 'ae2e0000000000896', 'ae2e0000000000897'];
  log.user(0, UNFINISHED_PROMPT);
  UNFINISHED_NAMES.forEach((description, i) => {
    const call = log.tool(5 + i * 2, 'Agent', { subagent_type: 'release-checker', description, prompt: 'Do it.', run_in_background: true });
    log.result(6 + i * 2, call, `Async agent launched successfully.\nagentId: ${ids[i]}`, { extra: { toolUseResult: { isAsync: true, status: 'async_launched', agentId: ids[i], description } } });
  });
  log.text(20, 'All three are running.');
  const named = UNFINISHED_NAMES.map((n, i) => `"${n.replace(/</g, '&lt;').replace(/>/g, '&gt;')}" (${ids[i]})`).join(', ');
  const notice = `<task-notification>\n${ids.map((id) => `<task-id>${id}</task-id>\n`).join('')}<status>stopped</status>\n<summary>3 background agents didn't finish before the previous session ended: ${named}.</summary>\n</task-notification>`;
  log.user(60, notice, { origin: { kind: 'task-notification' }, promptSource: 'system' });
  log.user(61, 'Where were we?');
  log.text(65, 'Three agents had not finished.');
}

// ---------- details panel ----------

const DETAILS_PROMPT = 'E2E transcript details panel';

function detailsLog(log) {
  log.user(0, DETAILS_PROMPT);
  const edit = log.tool(5, 'Edit', { file_path: path.join(log.cwd, 'src', 'app.ts'), old_string: 'a', new_string: 'b' });
  log.result(6, edit, 'Edited.');
  const write = log.tool(10, 'Write', { file_path: path.join(log.cwd, 'notes', 'plan.md'), content: '# Plan' });
  log.result(11, write, 'Created.');
  const todos = log.tool(15, 'TodoWrite', { todos: [{ content: 'Write the tests', status: 'completed', activeForm: 'Writing the tests' }, { content: 'Ship it', status: 'pending', activeForm: 'Shipping it' }] });
  log.result(16, todos, 'Todos updated.');
  const skill = log.tool(20, 'Skill', { skill: 'start-change' });
  log.result(21, skill, 'Launching skill.');
  const web = log.tool(25, 'WebFetch', { url: 'https://example.com/docs', prompt: 'Summarise' });
  log.result(26, web, 'A page.');
  log.text(30, `First prompt done.\n\n${filler(20)}`);
  log.user(60, 'Second prompt: add caching.');
  log.text(65, `Caching added.\n\n${filler(20)}`);
  log.user(90, 'Third prompt: write it up.');
  log.text(95, `Written up.\n\n${filler(20)}`);
}

// ---------- what the subagents changed ----------

const BY_SUBAGENTS_PROMPT = 'E2E transcript files changed by subagents';
const BY_SUBAGENTS_FILES = 400;
/** In the work folder, where a file of the subagent's worktree went. */
const MERGED_FILE = 'e2e-merged-file.ts';

function bySubagentsLog(log) {
  log.user(0, BY_SUBAGENTS_PROMPT);
  runCall(log, 10);
  log.text(65, 'The subagent is done.');
}

/** The log of a subagent that changed hundreds of files in a worktree that is gone, and committed them. */
function bySubagentsFiles({ id, cwd }) {
  const worktree = path.join(cwd, '.claude', 'worktrees', 'agent-gone');
  const names = [MERGED_FILE, ...Array.from({ length: BY_SUBAGENTS_FILES - 1 }, (_, i) => path.join('src', `part${i + 1}.ts`))];
  const lines = [];
  const add = (rec) => lines.push(JSON.stringify({ isSidechain: true, agentId: AGENT, sessionId: id, cwd: worktree, uuid: `${AGENT}-${lines.length}`, timestamp: new Date(Date.now() - 29 * 3600 * 1000 + lines.length * 10).toISOString(), ...rec }));
  const step = (name, input, output) => {
    const call = `toolu_by_${lines.length}`;
    add({ type: 'assistant', message: { id: `msg_by_${lines.length}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: call, name, input }], usage: { input_tokens: 5, output_tokens: 5 } } });
    add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: output }] } });
  };
  add({ type: 'user', message: { role: 'user', content: 'Change the files.' } });
  for (const name of names) step('Edit', { file_path: path.join(worktree, name), old_string: 'a', new_string: 'b' }, 'The file has been updated.');
  step('Bash', { command: 'git commit -am "Change every part"' }, '[worker abc1234] Change every part');
  return {
    [`${id}/subagents/agent-${AGENT}.jsonl`]: lines.join('\n') + '\n',
    [`${id}/subagents/agent-${AGENT}.meta.json`]: JSON.stringify({ agentType: 'release-checker', description: 'Check the release', toolUseId: 'toolu_e2e_1', finished: true }),
  };
}

// ---------- the scrollbars beside Session details ----------

const SCROLLBARS_PROMPT = 'E2E transcript scrollbars beside the details panel';
/** A word only the scrollbar session has, in its first reply: a search for it opens the transcript with the find bar. */
const SCROLLBARS_NEEDLE = 'quillmarrow';

/** Twenty-four prompts, each with a file read and a reply of a few paragraphs: a long conversation and a long Prompts list. */
function scrollbarsLog(log) {
  for (let i = 0; i < 24; i++) {
    log.user(i * 30, i ? `Prompt ${i + 1} of the scrollbar session.` : SCROLLBARS_PROMPT);
    const read = log.tool(i * 30 + 5, 'Read', { file_path: path.join(log.cwd, 'src', `part${i}.ts`) });
    log.result(i * 30 + 6, read, `export const part${i} = ${i};`);
    log.text(i * 30 + 10, `Reply ${i + 1}${i ? '' : `, about the ${SCROLLBARS_NEEDLE}`}.\n\n${filler(6)}`);
  }
}

// ---------- dragging Session details wider ----------

const RESIZE_PROMPT = 'E2E transcript drag the details panel wider';

/** Twelve prompts, each editing a file deep in the tree: a conversation to scroll and rows cut short at 300 px. */
function resizeLog(log) {
  for (let i = 0; i < 12; i++) {
    log.user(i * 30, i ? `Prompt ${i + 1} of the resize session.` : RESIZE_PROMPT);
    const file = path.join(log.cwd, 'packages', 'workspace-settings', 'src', 'components', 'preferences', `the-panel-section-number-${i + 1}-with-a-long-name.tsx`);
    const edit = log.tool(i * 30 + 5, 'Edit', { file_path: file, old_string: 'a', new_string: 'b' });
    log.result(i * 30 + 6, edit, 'Edited.');
    log.text(i * 30 + 10, `Reply ${i + 1}.\n\n${filler(6)}`);
  }
}

// ---------- an in-progress to-do past the eighth row ----------

const TODOS_PROMPT = 'E2E transcript in-progress to-do past row 8';

/** Claude's to-do list of twelve steps as TodoWrite writes it, `done` of them completed and the next in progress. */
const todoList = (done) =>
  Array.from({ length: 12 }, (_, i) => ({
    content: `Step ${i + 1}`,
    status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending',
    activeForm: `Doing step ${i + 1}`,
  }));

function todosLog(log) {
  log.user(0, TODOS_PROMPT);
  const todos = log.tool(5, 'TodoWrite', { todos: todoList(9) });
  log.result(6, todos, 'Todos updated.');
  log.text(10, 'On step 10 now.');
}

// ---------- compare a markdown file with before the session ----------

const COMPARE_PROMPT = 'E2E transcript compare a markdown file';

/** A markdown file in a repository of its own, beside the work folder: what the session edited. */
const compareFile = (cwd) => path.join(path.dirname(cwd), 'e2e-compare-repo', 'notes.md');

function compareLog(log) {
  log.user(0, COMPARE_PROMPT);
  const edit = log.tool(5, 'Edit', { file_path: compareFile(log.cwd), old_string: 'helo world', new_string: 'hello world' });
  log.result(6, edit, 'Edited.');
  log.text(10, 'The typo is fixed.');
}

/**
 * Makes the repository for `compareFile`: one commit, dated before the session (its log starts 30 hours ago), with
 * the file as it was, then the file as the session left it.
 */
function makeCompareRepo(file) {
  const repo = path.dirname(file);
  mkdirSync(repo, { recursive: true });
  writeFileSync(file, '# Notes\n\nhelo world\n');
  const date = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      stdio: 'pipe',
    });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'Add notes');
  writeFileSync(file, '# Notes\n\nhello world\n');
}

// ---------- open a commit the session made ----------

const COMMIT_PROMPT = 'E2E transcript open a commit';
const COMMIT_SUBJECT = 'Tidy the notes and the app';

/** The repository the commit scenario's session worked in, by session id: its folder and the session's commit. */
const commitRepos = new Map();

/**
 * Makes a repository of its own beside the work folder, as the sandbox is made: a first commit, then the session's,
 * which changes `app.txt`, adds `added.txt`, deletes `gone.txt` and fixes a typo in `notes.md`. Returns its folder and
 * the session's commit.
 */
function makeCommitRepo(cwd) {
  const repo = path.join(path.dirname(cwd), 'e2e-commit-repo');
  mkdirSync(repo, { recursive: true });
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' })
      .toString()
      .trim();
  const write = (rel, text) => writeFileSync(path.join(repo, rel), text);
  git('init', '-q');
  write('app.txt', 'start\n');
  write('gone.txt', 'old file\n');
  write('notes.md', '# Notes\n\nhelo world\n');
  git('add', '.');
  git('commit', '-q', '-m', 'Start');
  write('app.txt', 'start\nfinish\n');
  write('added.txt', 'a new file\n');
  write('notes.md', '# Notes\n\nhello world\n');
  rmSync(path.join(repo, 'gone.txt'));
  git('add', '-A');
  git('commit', '-q', '-m', COMMIT_SUBJECT);
  return { repo, hash: git('rev-parse', 'HEAD') };
}

/** The session ran in the repository and committed there; git commit's output names the commit. */
function commitLog(log) {
  const { hash } = commitRepos.get(log.id);
  log.user(0, COMMIT_PROMPT);
  const run = log.tool(5, 'Bash', { command: `git commit -am "${COMMIT_SUBJECT}"` });
  log.result(6, run, `[main ${hash.slice(0, 7)}] ${COMMIT_SUBJECT}\n 4 files changed, 3 insertions(+), 2 deletions(-)`);
  log.text(10, 'Committed.');
}

/**
 * The entries of the multi-file changes editor in front: each file's name, and the text of its diff's original (left)
 * and modified (right) editors, spaces as spaces. Monaco draws spaces as no-break spaces. Inline or side by side, both
 * editors are in the page.
 */
const changesEntries = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.multiDiffEntry')].map((e) => {
      // The editor's own lines, not the removed lines an inline diff draws in view zones, which have `.view-lines` too.
      const side = (which) => (e.querySelector(`.monaco-diff-editor .editor.${which} .lines-content > .view-lines`)?.textContent || '').replace(/ /g, ' ');
      return {
        name: e.querySelector('.header .title.modified .label-name')?.textContent ?? e.querySelector('.header .file-path')?.textContent ?? '',
        left: side('original'),
        right: side('modified'),
      };
    }),
  );

// ---------- pull requests ----------

const PRS_PROMPT = 'E2E transcript every pull request';

/** Three pull requests: one the session opened itself, two its subagents did (only a `pr-link` record each), one of them logged twice. */
function pullRequestsLog(log) {
  const link = (sec, n) =>
    log.lines.push(JSON.stringify({ type: 'pr-link', sessionId: log.id, prNumber: n, prUrl: `https://github.com/example/demo/pull/${n}`, prRepository: 'example/demo', timestamp: new Date(log.start + sec * 1000).toISOString() }));
  log.user(0, PRS_PROMPT);
  link(3, 21);
  const run = log.tool(5, 'Bash', { command: 'gh pr create --fill' });
  log.result(6, run, 'https://github.com/example/demo/pull/22');
  link(6, 22);
  link(7, 21);
  link(8, 23);
  log.text(10, 'All three are open.');
}

// ---------- cost ----------

const COST_PROMPT = 'E2E transcript per-prompt cost';

/** Cost is (1000 input x $4 + output x $20) per million tokens; the first prompt runs 2 minutes, the second 45 seconds. */
function costLog(log) {
  log.user(0, COST_PROMPT);
  log.text(120, 'The first answer.', { out: 5000 });
  log.user(200, 'A second, bigger question.');
  log.text(245, 'The second answer.', { out: 20000 });
}

// ---------- live updates ----------

const LIVE_PROMPT = 'E2E transcript live update';
const SHORTER_PROMPT = 'E2E transcript in a tab that gets shorter';
const GROWING_PROMPT = 'E2E transcript whose last reply grows';
const BRANCH_PROMPT = 'E2E transcript other branch';

function liveLog(log) {
  log.user(0, LIVE_PROMPT);
  const run = log.tool(5, 'Bash', { command: 'npm test' });
  log.result(8, run, 'all passing');
  log.text(10, `The first answer.\n\n${filler()}`);
}

function branchLog(log) {
  log.user(0, BRANCH_PROMPT);
  log.text(5, 'The first answer.');
  log.user(20, 'The second question.');
  log.text(25, 'The second answer.');
}

const REWIND_PROMPT = 'E2E transcript rewound turns';

/**
 * A conversation rewound in place, as Claude Code 2.1.337 logs a `rewind_conversation`: the cut turn stays in the log,
 * a `last-prompt` record with `rewound: true` names it, and the next prompt is parented on the entry kept before it.
 */
function rewoundLog(log) {
  log.user(0, REWIND_PROMPT);
  const kept = log.text(5, 'Noted: apple.');
  const cut = log.user(20, 'Remember the word banana too.');
  log.text(25, 'Noted: banana.');
  log.lines.push(JSON.stringify({ type: 'last-prompt', lastPrompt: 'Remember the word banana too.', leafUuid: kept.uuid, explicit: true, rewound: true, cutUuid: cut.uuid, sessionId: log.id }));
  log.push({ ...log.base(60, kept.uuid), type: 'user', message: { role: 'user', content: 'Which words did I ask you to remember?' } });
  log.text(65, 'Just apple.');
}

// ---------- zoom ----------

const ZOOM_PROMPT = 'E2E transcript zoom with the wheel';
const ZOOM_TABS_PROMPT = 'E2E transcript zoom in every tab';
const ZOOM_OTHER_PROMPT = 'E2E transcript zoom, the other tab';
const ZOOM_STATS_PROMPT = 'E2E transcript zoom and the top bar stats';
const PIN_PROMPT = 'E2E transcript pinned header';
const QUOTE_PROMPT = 'E2E transcript quote in reply';

/** Twelve questions and answers, each answer a few paragraphs, so there is a message at the top to keep there. */
function zoomLog(prompt) {
  return (log) => {
    log.user(0, prompt);
    for (let i = 1; i <= 12; i++) {
      log.text(i * 20, `Answer ${i}.\n\n${filler(5)}\n\n\`\`\`ts\nconst answer${i} = ${i};\n\`\`\``);
      if (i < 12) log.user(i * 20 + 10, `Question ${i + 1}.`);
    }
  };
}

/** The page's zoom, 1 at 100%. */
const zoomOf = async (ctx) => (await page(ctx)).evaluate(() => Number(getComputedStyle(document.body).zoom) || 1);
const waitZoom = (ctx, z, what) => waitFor(what ?? `the transcript's zoom to be ${z}`, async () => Math.abs((await zoomOf(ctx)) - z) < 0.001, 10_000);
/** Drawn heights of parts with a fixed pixel size: the message box's Send button and a top-bar icon button. */
const fixedSizes = async (ctx) =>
  (await page(ctx)).evaluate(() => ['#composer-send', '#side-toggle'].map((s) => document.querySelector(s).getBoundingClientRect().height));

/** Ctrl+wheel over the editor area: negative `deltaY` is away from the reader, which zooms in. */
async function ctrlWheel(ctx, deltaY, times = 1) {
  const box = await ctx.page.locator('.part.editor').boundingBox();
  await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await ctx.page.keyboard.down('Control');
  try {
    for (let i = 0; i < times; i++) {
      await ctx.page.mouse.wheel(0, deltaY);
      // One notch at a time: each is one step, and the extension sends the level back before the next.
      await new Promise((r) => setTimeout(r, 120));
    }
  } finally {
    await ctx.page.keyboard.up('Control');
  }
}

/** The user settings.json of the test window. */
const settingsFile = (ctx) => path.join(ctx.s.userData, 'User', 'settings.json');
const zoomInSettings = (ctx) => JSON.parse(readFileSync(settingsFile(ctx), 'utf8'))['claudeSessions.transcriptZoom'];
/** Sets (or with undefined removes) transcriptZoom in settings.json by hand, as a person editing the file would. */
function editZoomSetting(ctx, value) {
  const settings = JSON.parse(readFileSync(settingsFile(ctx), 'utf8'));
  if (value === undefined) delete settings['claudeSessions.transcriptZoom'];
  else settings['claudeSessions.transcriptZoom'] = value;
  writeFileSync(settingsFile(ctx), JSON.stringify(settings, null, 2));
}

/**
 * Sets transcriptZoom in settings.json by hand and waits for the tab to be at that level, for a scenario that only
 * needs the page at a given width, not one that checks how the zoom follows the setting. It waits first for VS Code to
 * report the new value (the Claude Code stub's `settings` events). VS Code writes a setting the extension changes (a
 * dragged Session details width) into settings.json from its own copy of the file, so a hand edit just before that
 * write lands is lost (SA-379). A scenario waits for such a write before calling this; an edit VS Code still never
 * reports is written once more, with a `note:` line, since that is VS Code dropping a change on disk, not the
 * extension. A tab that still does not take the level fails, naming what VS Code reported and what the extension made
 * of it (`zoom-setting` events).
 */
async function zoomSettingTo(ctx, level, what) {
  const all = () => events(ctx.s);
  const since = all().at(-1)?.i ?? -1;
  const reported = () => all().some((e) => e.i > since && e.event === 'settings' && e.values.transcriptZoom === level);
  // A level the file already holds is no change, and VS Code reports none.
  const already = zoomInSettings(ctx) === level;
  editZoomSetting(ctx, level);
  const seen = already || await waitFor('VS Code to report the zoom', reported, 5_000).then(
    () => true,
    () => false,
  );
  if (!seen) {
    console.log(`     note: VS Code did not report transcriptZoom = ${level} within 5 s of the edit (the file now has ${zoomInSettings(ctx)}); writing it again`);
    editZoomSetting(ctx, level);
  }
  try {
    await waitZoom(ctx, level / 100, what);
  } catch (err) {
    const after = all().filter((e) => e.i > since && (e.event === 'settings' || e.event === 'zoom-setting'));
    const lines = after.map((e) => (e.event === 'settings' ? `settings transcriptZoom=${e.values.transcriptZoom}` : `zoom-setting ${e.outcome} value=${e.value} zoom=${e.zoom}`));
    throw new Error(`${err.message}; page zoom ${await zoomOf(ctx).catch(() => '?')}; since the edit: ${lines.join(', ') || 'nothing reported'}`);
  }
}

/** Puts the zoom back to 100% for the scenarios after this one, whatever state a failure left it in. */
async function putZoomBack(ctx) {
  // A write the wheel set off may still be on its way.
  await new Promise((r) => setTimeout(r, 800));
  if (zoomInSettings(ctx) !== undefined) editZoomSetting(ctx, undefined);
}

/** Runs a command from View > Command Palette (see openCommandPalette). */
async function palette(ctx, title) {
  await openCommandPalette(ctx.page);
  await ctx.page.keyboard.type(title);
  const row = ctx.page
    .locator('.quick-input-list .monaco-list-row')
    .filter({ has: ctx.page.locator('.label-name', { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) })
    .first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
  await ctx.page.waitForSelector('.quick-input-widget', { state: 'hidden', timeout: 10_000 });
}

/** The transcript frame of a session other than the scenario's own, by id. */
const transcriptOf = (ctx, id, what) => frameWith(ctx.page, `body[data-session*="${id}"] #composer`, what);

// ---------- keep-warm ----------

const KEEP_WARM_PROMPT = 'E2E transcript keep-warm from the cache tile';
const KEEP_WARM_MENUS_PROMPT = 'E2E transcript keep-warm from the timer and the chevron';
const KEEP_WARM_TITLE = 'Keep Prompt Cache Warm';
const KEEP_WARM_CUSTOM = 'Keep warm for a custom time…';
const KEEP_WARM_DURATIONS = ['Keep warm for 30 min', 'Keep warm for 1 hour', 'Keep warm for 4 hours', 'Keep warm until I stop', KEEP_WARM_CUSTOM];
const KEEP_WARM_CUSTOM_PROMPT = 'E2E transcript keep-warm for a custom number of hours';

/** The custom choice's input box: its input, and the message under it ('' when none shows). */
/**
 * Picks the custom choice and waits for its input box. The box keeps the menu's title, so `pick`'s wait for the title
 * to go would never end: this waits for the list to go and the input to stay instead.
 */
async function pickCustomHours(ctx) {
  await atPicker(ctx, KEEP_WARM_TITLE);
  const row = ctx.page.locator('.quick-input-list .monaco-list-row').filter({ has: ctx.page.locator('.label-name', { hasText: KEEP_WARM_CUSTOM }) }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
  await waitFor(
    'the hours box',
    async () => (await quickInput(ctx).isVisible()) && !(await quickInput(ctx).locator('.quick-input-list .monaco-list-row').first().isVisible().catch(() => false)),
    10_000,
    150,
  );
}

const hoursBox = async (ctx) => {
  const w = quickInput(ctx);
  const input = w.locator('.quick-input-box input').first();
  const message = w.locator('.quick-input-message').first();
  return {
    input,
    value: await input.inputValue().catch(() => ''),
    message: (await message.isVisible().catch(() => false)) ? ((await message.innerText()) || '').replace(/\s+/g, ' ').trim() : '',
  };
};

/**
 * A session whose last request was two minutes ago and wrote a 1-hour cache: warm for 58 more minutes, so keep-warm's
 * first refresh would be 48 minutes away and no scenario here ever starts one. `tall` adds filler, so the page scrolls
 * and the top bar shows the compact stats.
 */
const warmLog = (prompt, tall) => (log) => {
  log.start = Date.now() - 2 * 60_000;
  log.user(0, prompt);
  log.text(1, tall ? filler() : 'Ready.', {
    usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 120_000 } },
  });
};

/**
 * Makes the seeded session's last request two minutes old again, as of now. The logs are seeded when the run starts, so
 * in a long run the cache has aged by the time a scenario reads the 30-minute row ("no refresh needed in that time"
 * needs more than 30 minutes left). The menu reads the extension's own copy of the session, not the page, so this waits
 * for the sidebar's card to show this very request's time before it returns. Call it before opening the transcript.
 *
 * The wait has to be for this request and not merely a recent one: early in a run the seeded request is recent too, so
 * such a wait passes before the extension has read the new line. Keep-warm notes the last request when it starts, and a
 * request it reads after that counts as the next real turn: one that wrote its cache and read none, so the tile says the
 * turn "did not read its context from the cache" in place of the stop note (SA-267).
 */
async function freshenWarmLog(ctx) {
  const log = logs.get(ctx.id);
  const from = log.lines.length;
  const rec = log.text((Date.now() - 2 * 60_000 - log.start) / 1000, 'Ready.', {
    usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 120_000 } },
  });
  log.flush(ctx.s, from);
  const at = Date.parse(rec.timestamp);
  const side = await sidebar(ctx);
  await waitFor(
    "the sidebar card to show the session's new last request",
    async () => side.$eval(`.card[data-id$=":${ctx.id}"] time[data-t]`, (t, at) => Number(t.dataset.t) >= at, at).catch(() => false),
    20_000,
  );
}

const quickInput = (ctx) => ctx.page.locator('.quick-input-widget');

/** Waits for the workbench picker whose title contains `title`. */
async function atPicker(ctx, title) {
  await waitFor(
    `the picker "${title}"`,
    async () => {
      const w = quickInput(ctx);
      return (await w.isVisible()) && ((await w.locator('.quick-input-title').first().innerText()) || '').includes(title) && (await w.locator('.quick-input-list').isVisible());
    },
    15_000,
    200,
  );
}

/**
 * Opens the session's transcript in a new tab and waits until the extension has acted on its page's first load, so a
 * picker opened from the page next is not closed under the scenario. Once that page has loaded, the extension focuses
 * the tab again (`focus-on-load`, docs/dev/e2e.md), and a focus moving into the webview closes an open picker. In a
 * slow window the ⌄ menu opened first and the re-focus then closed it: the rows stayed in the page, hidden, and the click
 * on one waited its 30 s out (SA-471). A click before the page's `load` now skips the re-focus (SA-473), but one just
 * after it can still meet it.
 */
async function openTranscriptSettled(ctx) {
  const since = Date.now();
  await openTranscript(ctx);
  const loaded = await waitFor(
    "the extension to act on the new tab's first page load",
    () => events(ctx.s).find((e) => e.event === 'focus-on-load' && e.session === ctx.id && e.t >= since),
    10_000,
  );
  if (loaded.refocused) {
    await waitForKeyboard(ctx, () => page(ctx), 'the new transcript tab to take the keyboard', since);
  }
}

/** The open picker's rows: label and description. */
const pickerRows = async (ctx) =>
  ctx.page.locator('.quick-input-list .monaco-list-row').evaluateAll((rows) =>
    rows.map((r) => ({
      label: (r.querySelector('.label-name')?.textContent || '').replace(/\s+/g, ' ').trim(),
      description: (r.querySelector('.label-description')?.textContent || '').replace(/\s+/g, ' ').trim(),
    })),
  );

/** In the picker titled `title`, clicks the row whose label is exactly `label`. */
async function pick(ctx, title, label) {
  await atPicker(ctx, title);
  const row = ctx.page
    .locator('.quick-input-list .monaco-list-row')
    .filter({ has: ctx.page.locator('.label-name', { hasText: new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }) })
    .first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
  await waitFor(`the picker "${title}" to close`, async () => !(await pickerShowing(ctx, title)), 10_000);
}

/**
 * Whether the picker titled `title` is still the one showing. A pick that opens another picker (Continue in New
 * Session's tool, then the keep-warm menu) reuses the same widget about 20-40 ms later (SA-103), so "no picker" may
 * never be seen between them; another title showing means this one has closed.
 */
async function pickerShowing(ctx, title) {
  const w = quickInput(ctx);
  return (await w.isVisible()) && ((await w.locator('.quick-input-title').first().innerText()) || '').includes(title);
}

/** The tile's value, sub line and note, the top-bar timer, and whether the tile offers the menu and shows Stop. */
const cacheView = async (ctx) =>
  (await page(ctx)).evaluate(() => {
    const tile = document.querySelector('.stat.cache');
    const t = (sel, root = tile) => (root?.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim();
    const note = tile?.querySelector('[data-keep-warm-note]');
    return {
      value: t('[data-cache-value]'),
      sub: t('.stat-sub'),
      note: note && !note.hidden ? t('[data-keep-warm-note]') : '',
      offer: !!tile?.matches('.keep-warm-offer[data-cmd="keepWarmMenu"][role="button"]'),
      stop: !!tile && !tile.querySelector('[data-cmd="keepWarmStop"]').hidden,
      timer: t('[data-cache-short]', document.querySelector('.topbar-stats')),
      timerOffer: !!document.querySelector('.topbar-stats .cache.keep-warm-offer[data-cmd="keepWarmMenu"]'),
    };
  });

const KEPT_WARM_PAST_LOG_PROMPT = 'E2E transcript kept warm past the log expiry';
const EXPIRED = /The prompt cache has expired/;
/** The line under the box for a terminal target: Send resumes this session there, or starts a new one with a handoff. */
const RESUMES = /Resumes this session in /;
const HANDOFF = /with a handoff/;

/**
 * A session whose last request was ten minutes ago and wrote a 5-minute cache of 150k tokens: by the log alone the
 * cache expired five minutes ago, and on a context that large the line under the box says so.
 */
const coldLog = (prompt) => (log) => {
  log.start = Date.now() - 10 * 60_000;
  log.user(0, prompt);
  log.text(1, 'Ready.', {
    usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 150_000, cache_creation: { ephemeral_5m_input_tokens: 150_000, ephemeral_1h_input_tokens: 0 } },
  });
};

/** The line under the message box. */
const composerLine = async (ctx) => (await page(ctx)).evaluate(() => (document.getElementById('composer-status')?.textContent || '').replace(/\s+/g, ' ').trim());

/**
 * Posts a keep-warm view to the page as the extension does on a refresh or a stop, with `expiresAt` relative to the
 * page's clock. A real refresh is a no-persist claude process minutes into the schedule, which the stand-in does not play.
 */
const postKeepWarm = async (ctx, view) =>
  (await page(ctx)).evaluate((v) => window.postMessage({ type: 'keepWarm', view: { ...v, expiresAt: Date.now() + v.expiresAt } }, '*'), view);

/** No ping process started for the session: the stand-in recorded nothing for it. */
function assertNoPing(ctx) {
  const started = events(ctx.s, ctx.id).filter((e) => e.event === 'start');
  assert(!started.length, `a claude process started for the session: ${JSON.stringify(started)}`);
}

// ---------- the top bar's figures in a narrow editor ----------

const NARROW_PROMPT = 'E2E transcript top bar figures in a narrow editor';

/**
 * Every figure the top bar can show: a model with an effort, the context, a warm 1-hour cache, the cost and the tokens,
 * and a tool call, so the bar has its Tool calls switch too. The reply is tall, so the page opens with the hero out of
 * view and the figures in the bar.
 */
function narrowLog(log) {
  log.start = Date.now() - 2 * 60_000;
  log.user(0, NARROW_PROMPT);
  // The mode the session last ran in, which the top bar shows after the model (SA-313).
  log.lines.push(JSON.stringify({ type: 'permission-mode', permissionMode: 'acceptEdits', sessionId: log.id }));
  const id = log.tool(1, 'Bash', { command: 'npm test', description: 'Run the tests' });
  log.result(2, id, 'All tests passed.');
  log.text(3, filler(), {
    usage: { input_tokens: 10, output_tokens: 1_200, cache_read_input_tokens: 0, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 120_000 } },
  });
}

/** The VS Code window's content size, in the units the page measures in at 100%. */
const windowSize = (ctx) => ctx.app.evaluate(({ BrowserWindow }) => {
  const win = BrowserWindow.getAllWindows()[0];
  const [w, h] = win.getContentSize();
  return { w, h, maximized: win.isMaximized() };
});
const setWindowWidth = (ctx, w, h) =>
  ctx.app.evaluate(({ BrowserWindow }, [w, h]) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win.isMaximized()) win.unmaximize();
    win.setContentSize(Math.round(w), Math.round(h));
  }, [w, h]);

/**
 * The room the figures have (the strip's width) and what they need to show whole: a copy of the strip, out of sight and
 * as wide as its content, with no figure cut short.
 */
const stripRoom = async (ctx) =>
  (await page(ctx)).evaluate(() => {
    const strip = document.querySelector('.strip-stats');
    const copy = strip.cloneNode(true);
    copy.removeAttribute('id');
    copy.style.cssText = 'position: absolute; visibility: hidden; flex: none; width: max-content; overflow: visible';
    for (const f of copy.children) f.style.cssText = '';
    strip.parentElement.append(copy);
    const need = copy.getBoundingClientRect().width;
    copy.remove();
    return { room: strip.getBoundingClientRect().width, need };
  });

/** Resizes the window until the strip is `room(need)` px wide, give or take a pixel, and returns what it measured. */
async function setRoom(ctx, room) {
  let m = await stripRoom(ctx);
  for (let i = 0; i < 6 && Math.abs(m.room - room(m.need)) > 1; i++) {
    const { w, h } = await windowSize(ctx);
    const want = room(m.need);
    await setWindowWidth(ctx, w + want - m.room, h);
    await waitFor('the window to take its new width', async () => Math.abs((await stripRoom(ctx)).room - m.room) > 0.5, 5_000).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    m = await stripRoom(ctx);
  }
  assert(Math.abs(m.room - room(m.need)) <= 1, `the top bar's figures have ${m.room} px, not the ${room(m.need)} px asked for`);
  return m;
}

/** The figures in the top bar as drawn: each one's text and title, and whether it shows, whole or cut short. */
const stripView = async (ctx) =>
  (await page(ctx)).evaluate(() => {
    const strip = document.querySelector('.strip-stats');
    const bar = document.querySelector('.topbar-stats');
    const end = strip.getBoundingClientRect().right;
    const toggle = bar.querySelector('.switch');
    const t = toggle.getBoundingClientRect();
    const hit = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
    return {
      // The strip clips what overflows it: nothing may.
      overflow: strip.scrollWidth - strip.clientWidth,
      figures: [...strip.children].map((f) => {
        const text = f.lastElementChild;
        return {
          title: f.dataset.tip || '',
          text: text.textContent,
          shown: f.getClientRects().length > 0,
          inside: f.getBoundingClientRect().right <= end + 0.5,
          cut: text.scrollWidth > text.clientWidth,
          ellipsis: getComputedStyle(text).textOverflow === 'ellipsis',
        };
      }),
      toggleReachable: t.width > 0 && t.left >= end - 0.5 && t.right <= bar.getBoundingClientRect().right + 0.5 && !!hit && toggle.contains(hit),
    };
  });

/** Every figure is whole, cut short with an ellipsis and its whole value in its title, or (`hiding`) left out. */
function assertNoneClipped(view, when, { hiding = false } = {}) {
  assert(view.overflow <= 0, `${when}, the top bar's figures overflow it by ${view.overflow} px`);
  for (const f of view.figures) {
    if (!f.shown) {
      assert(hiding, `${when}, the figure "${f.text}" is left out`);
      continue;
    }
    assert(f.inside, `${when}, the figure "${f.text}" runs past the end of the bar`);
    // The cache's title starts its text with a capital.
    if (f.cut) assert(f.ellipsis && f.title.toLowerCase().includes(f.text.toLowerCase()),`${when}, the figure "${f.text}" is cut short with no ellipsis, or its title "${f.title}" lacks the whole value`);
  }
  assert(view.figures[0].shown, `${when}, not even the first figure shows`);
  assert(view.toggleReachable, `${when}, the Tool calls switch is not in the bar, or something covers it`);
}

// ---------- scenarios ----------

export default {
  name: 'transcript',
  // A second tab for the zoom to reach.
  sessions: [{ key: 'zoomOther', prompt: ZOOM_OTHER_PROMPT }],
  scenarios: [
    // ---- tooltips (SA-289): media/tooltip.js, not Chromium's own ----
    {
      name: 'transcript-tooltip-hover-stays',
      prompt: 'E2E transcript tooltip hover',
      async run(ctx) {
        await openTranscript(ctx);
        const frame = await page(ctx);
        await checkTooltipHover(ctx, frame, frame.locator('.topbar-actions [data-cmd="refresh"]'), frame.locator('.hero h1'), 'Reload');
      },
    },
    {
      name: 'transcript-tooltip-keyboard-focus',
      prompt: 'E2E transcript tooltip keyboard',
      async run(ctx) {
        await openTranscript(ctx);
        const frame = await page(ctx);
        // From the title, Tab goes to the first button in the top bar, Resume.
        const tip = await checkTooltipFocus(ctx, frame, frame.locator('.topbar-title'), ['Tab']);
        assert(/^Resume/.test(tip), `Tab from the title focused "${tip}", not Resume`);
      },
    },
    {
      name: 'transcript-tooltip-flips-above',
      prompt: 'E2E transcript tooltip flips above',
      async run(ctx) {
        await openTranscript(ctx);
        const frame = await page(ctx);
        const delay = await tooltipDelay(frame);
        const hover = async (button, what) => {
          const want = await button.getAttribute('data-tip');
          assert(want, `${what} has no tooltip`);
          // From the title, which has no tooltip.
          const h1 = await frame.locator('.hero h1').boundingBox();
          await ctx.page.mouse.move(h1.x + 20, h1.y + h1.height / 2, { steps: 3 });
          await waitFor('no tooltip', async () => !(await tooltipState(frame)).open, 3_000);
          const el = await button.boundingBox();
          await ctx.page.mouse.move(el.x + el.width / 2, el.y + el.height / 2, { steps: 5 });
          const shown = await waitFor(`the tooltip of ${what}`, async () => {
            const s = await tooltipState(frame);
            return s.open && s.text === want ? s : undefined;
          }, delay + 5_000, 50);
          return { el, shown };
        };
        // Send is disabled while the box is empty, and still shows its tooltip, as a native one did.
        const send = frame.locator('#composer-send');
        assert(await send.isDisabled(), 'Send is not disabled with the box empty');
        const s = await hover(send, 'the disabled Send');
        const clear = s.shown.side === 'above' ? s.shown.box.y + s.shown.box.height <= s.el.y + 0.5 : s.shown.box.y >= s.el.y + s.el.height - 0.5;
        assert(clear, `the tooltip covers Send: ${JSON.stringify(s)}`);
        // A button on the panel's bottom edge, with no room below: its tooltip opens above it. Added by the test, since the
        // composer leaves room below in a window this tall; the page takes its title over as it does any other.
        await frame.evaluate(() => {
          const b = document.createElement('button');
          b.id = 'e2e-bottom';
          b.textContent = 'Bottom';
          b.title = 'At the bottom of the panel, where there is no room for a tooltip below';
          Object.assign(b.style, { position: 'fixed', left: '40%', bottom: '0px', zIndex: '5' });
          document.body.appendChild(b);
        });
        try {
          const bottom = frame.locator('#e2e-bottom');
          await waitFor('the page to take the added title over', async () => (await bottom.getAttribute('title')) === null && !!(await bottom.getAttribute('data-tip')), 3_000);
          const b = await hover(bottom, 'the button at the bottom');
          assert(b.shown.side === 'above' && b.shown.box.y + b.shown.box.height <= b.el.y + 0.5, `the tooltip is not above the button: ${JSON.stringify(b)}`);
        } finally {
          await ctx.page.mouse.move(0, 0);
          await frame.evaluate(() => document.getElementById('e2e-bottom')?.remove()).catch(() => undefined);
        }
      },
    },
    {
      name: 'transcript-tooltip-a11y-unchanged',
      prompt: 'E2E transcript tooltip accessibility',
      async run(ctx) {
        await openTranscript(ctx);
        // Every title the page wrote: the same names and descriptions in Chromium's accessibility tree as before.
        await checkTooltipAccessibility(ctx, await page(ctx), 'the transcript');
      },
    },
    {
      name: 'transcript-tool-rows',
      prompt: TOOLS_PROMPT,
      log: (info) => logOf(info, (log) => toolsLog(info.cwd, log, TOOLS_PROMPT)),
      async run(ctx) {
        await openTranscript(ctx);
        const [head] = await text(ctx, '.tool-group-head');
        assert(/3 tool calls/.test(head) && /1 failed/.test(head), `the tool group should say 3 tool calls, 1 failed; it says "${head}"`);
        assert((await count(ctx, 'details.tool')) === 3, 'three tool rows');
        assert((await count(ctx, 'details.tool[open]')) === 0, 'tool rows start closed');
        assert((await count(ctx, 'details.tool .status.ok')) === 2 && (await count(ctx, 'details.tool .status.error')) === 1, 'two rows show a check and one shows the failure mark');
        const row = async (i) => (await page(ctx)).locator('details.tool').nth(i);
        const open = async (i) => {
          await (await row(i)).locator('summary').click();
          await waitFor(`tool row ${i + 1} to open`, async () => (await row(i)).evaluate((el) => el.open));
          return (await row(i)).locator('.tool-body').innerText();
        };
        // An edit shows what it replaced and what it put there. Its log has no structuredPatch, so it is a line diff of
        // the edit's own text, with no line numbers (SA-167).
        const edit = await open(0);
        assert(/slow/.test(edit) && /fast/.test(edit), `the edit's body should show its change; it shows "${edit}"`);
        const diff = (await row(0)).locator('.line-diff');
        const lines = await diff.locator('tr').evaluateAll((trs) => trs.map((tr) => [tr.className, tr.querySelector('.code')?.textContent]));
        assert(JSON.stringify(lines) === JSON.stringify([['del', 'const mode = "slow";'], ['add', 'const mode = "fast";']]), `the edit shows as a removed line, then an added one; it shows ${JSON.stringify(lines)}`);
        assert((await diff.locator('td.ln').count()) === 0, 'with no logged patch there are no line numbers');
        assert(JSON.stringify(await diff.locator('.w').allInnerTexts()) === JSON.stringify(['slow', 'fast']), 'the changed word is marked on both lines');
        // A command shows its input and its output.
        const ok = await open(1);
        assert(/npm test/.test(ok) && /12 passing/.test(ok), `the command's body should show input and output; it shows "${ok}"`);
        // A failed one shows its error.
        const bad = await open(2);
        assert(/lint failed/.test(bad), `the failed command's body should show its error; it shows "${bad}"`);
        assert((await (await row(2)).locator('pre.error').count()) === 1, 'the error output is marked as an error');
        // Clicking again closes it.
        await (await row(1)).locator('summary').click();
        await waitFor('tool row 2 to close', async () => !(await (await row(1)).evaluate((el) => el.open)));
      },
    },
    {
      name: 'transcript-hide-tool-calls',
      prompt: HIDE_PROMPT,
      log: (info) => logOf(info, (log) => toolsLog(info.cwd, log, HIDE_PROMPT)),
      async run(ctx) {
        await openTranscript(ctx);
        const frame = await page(ctx);
        assert(await frame.isVisible('.tool-group'), 'tool calls show to begin with');
        assert((await text(ctx, '[data-tool-label]'))[0] === 'Show 3 tool calls', 'the switch counts the tool calls');
        try {
          await frame.click('.hero .switch');
          await waitFor('the tool calls to hide', async () => !(await (await page(ctx)).isVisible('.tool-group')));
          const states = await (await page(ctx)).$$eval('[data-tools-toggle]', (els) => els.map((e) => e.checked));
          assert(states.length >= 2 && states.every((c) => !c), 'the hero switch and the top bar switch both turn off');
          assert(await (await page(ctx)).isVisible('.msg.assistant .md'), 'the replies stay when the tool calls hide');
        } finally {
          // The choice is kept in the tab, so put it back for the scenarios after this one.
          const again = await page(ctx);
          if (await again.$eval('body', (b) => b.classList.contains('hide-tools'))) await again.click('.hero .switch');
        }
        await waitFor('the tool calls to show again', async () => (await page(ctx)).isVisible('.tool-group'));
      },
    },
    {
      name: 'transcript-user-modified-edit',
      prompt: EDITED_PROMPT,
      log: (info) => logOf(info, (log) => editedLog(info.cwd, log)),
      async run(ctx) {
        await openTranscript(ctx);
        const row = (await page(ctx)).locator('details.tool').first();
        // The closed row already says the user changed it.
        const flag = row.locator('summary .tool-edited');
        assert((await flag.count()) === 1, 'the row is marked as edited by you');
        const title = await flag.getAttribute('data-tip');
        assert(/You changed Claude's proposal before allowing it/.test(title ?? ''), `the mark's tooltip should explain it; it says "${title}"`);
        await row.locator('summary').click();
        await waitFor('the edited row to open', async () => row.evaluate((el) => el.open));
        const note = await row.locator('.tool-edited-note').innerText();
        assert(/You changed Claude's proposal before allowing it\. This is what ran\./.test(note), `the body should carry the note; it says "${note}"`);
        // What ran, not what Claude proposed, from the logged patch.
        const added = await row.locator('.line-diff tr.add').innerText();
        assert(/farewell world/.test(added), `the change should show the applied text; it shows "${added}"`);
        const body = await row.locator('.tool-body').innerText();
        assert(!/goodbye world/.test(body), `the proposal should not show; the body is "${body}"`);
      },
    },
    {
      name: 'transcript-question-preview',
      prompt: QUESTION_PREVIEW_PROMPT,
      log: (info) => logOf(info, (log) => questionPreviewLog(log)),
      async run(ctx) {
        await openTranscript(ctx);
        const card = (await page(ctx)).locator('.logged-ask');
        assert((await card.count()) === 1, 'the logged question is drawn as an answered card');
        assert((await count(ctx, 'details.tool')) === 0, 'the question is not a tool row as well');
        const reply = await card.locator('.ask-reply').innerText();
        assert(reply.trim() === 'Boxed', `the answer should be "Boxed"; it is "${reply}"`);
        // The preview sits under the answer, line for line, as a block of its own.
        const preview = card.locator('.ask-answered .ask-reply + pre.ask-preview');
        assert((await preview.count()) === 1, 'the selected preview follows the answer');
        const shown = await preview.innerText();
        assert(shown === SIGN_PREVIEW, `the preview should keep its lines; it shows ${JSON.stringify(shown)}`);
        const box = await preview.boundingBox();
        assert(!!box && box.height > 30 && box.width > 100, `the preview should be visible; its box is ${JSON.stringify(box)}`);
        const space = await preview.evaluate((el) => getComputedStyle(el).whiteSpace);
        assert(space === 'pre', `the preview keeps its spacing; white-space is ${space}`);
        const notes = (await card.locator('.ask-notes').innerText()).replace(/\s+/g, ' ').trim();
        assert(notes === `Notes: ${SIGN_NOTES}`, `the user's notes should show; they read "${notes}"`);
        assert(/Answered/.test(await card.locator('.perm-outcome').innerText()), 'the card says the question was answered');
      },
    },
    {
      name: 'transcript-question-unanswered',
      prompt: QUESTION_UNANSWERED_PROMPT,
      log: (info) => logOf(info, (log) => questionUnansweredLog(log)),
      async run(ctx) {
        await openTranscript(ctx);
        const card = (await page(ctx)).locator('.logged-ask');
        assert((await card.count()) === 1, 'the logged question is drawn as an answered card');
        const replies = (await card.locator('.ask-reply').allInnerTexts()).map((t) => t.trim());
        const want = ['Oak', 'Skipped', 'No preference', 'Dismissed'];
        assert(JSON.stringify(replies) === JSON.stringify(want), `the replies should read ${JSON.stringify(want)}; they read ${JSON.stringify(replies)}`);
        assert(!/\[No preference\]|User dismissed/.test(await card.innerText()), 'no stand-in answer shows as it was stored');
        // A question with no answer is set apart from a picked option: muted, in italics, with an icon.
        const picked = card.locator('.ask-reply:not(.ask-unanswered)');
        const none = card.locator('.ask-reply.ask-unanswered');
        assert((await picked.count()) === 1 && (await none.count()) === 3, 'one picked option and three unanswered questions');
        const style = (loc) => loc.evaluate((el) => ({ color: getComputedStyle(el).color, fontStyle: getComputedStyle(el).fontStyle }));
        const a = await style(picked);
        const b = await style(none.first());
        assert(b.fontStyle === 'italic' && a.fontStyle !== 'italic', `only the unanswered ones are in italics; ${JSON.stringify({ a, b })}`);
        assert(a.color !== b.color, `an unanswered question is muted; both are ${a.color}`);
        assert((await none.first().locator('.codicon-circle-slash').count()) === 1, 'an unanswered question has its icon');
        assert(/Answered/.test(await card.locator('.perm-outcome').innerText()), 'a card with one answer is answered');
      },
    },
    {
      name: 'transcript-question-endings',
      prompt: QUESTION_ENDINGS_PROMPT,
      log: (info) => logOf(info, (log) => questionEndingsLog(log)),
      async run(ctx) {
        await openTranscript(ctx);
        const cards = (await page(ctx)).locator('.logged-ask');
        assert((await cards.count()) === 3, `the three questions are drawn as cards; found ${await cards.count()}`);
        const flat = async (loc) => (await loc.innerText()).replace(/\s+/g, ' ').trim();
        // Typed instead of picking: the text is the reply, under a muted label, and the card is answered.
        const typed = cards.nth(0);
        const reply = typed.locator('.ask-response .ask-reply');
        assert((await reply.count()) === 1 && (await flat(reply)) === BENCH_REPLY, `the typed text should be the reply; it reads "${await flat(typed)}"`);
        const label = typed.locator('.ask-response-label');
        assert((await flat(label)) === 'Typed reply', `the reply is labelled; the label reads "${await flat(label)}"`);
        const colours = await typed.evaluate((el) => [getComputedStyle(el.querySelector('.ask-response-label')).color, getComputedStyle(el.querySelector('.ask-response .ask-reply')).color]);
        assert(colours[0] !== colours[1], `the label is muted, unlike the reply; both are ${colours[0]}`);
        assert((await flat(typed.locator('.perm-outcome'))) === 'Answered', 'a typed reply is an answer');
        // A request for more questions: the answer so far, what was typed, and no Answered or Not answered.
        const more = await flat(cards.nth(1));
        assert(/Which path\? Gravel/.test(more) && more.includes(PATH_REPLY), `the follow-up card keeps the answer and the text; it reads "${more}"`);
        assert(/Asked for more questions/.test(more) && !/Answered|Not answered/.test(more), `the follow-up card says what happened; it reads "${more}"`);
        // An idle card: how long it waited and what was selected by then.
        const idle = await flat(cards.nth(2));
        assert(/Which pond\? Small/.test(idle), `the idle card keeps the selection; it reads "${idle}"`);
        assert(/No response after 2 min/.test(idle) && /Claude went on with what was selected by then/.test(idle), `the idle card says it timed out; it reads "${idle}"`);
        assert(!/away from keyboard|Answered/.test(idle), `no result text or Answered on the idle card; it reads "${idle}"`);
      },
    },
    {
      name: 'transcript-plan-cards',
      prompt: PLAN_PROMPT,
      log: (info) => logOf(info, (log) => planLog(info.cwd, log)),
      async run(ctx) {
        await openTranscript(ctx);
        const cards = (await page(ctx)).locator('.logged-plan');
        assert((await cards.count()) === 2, `both plans are drawn as plan cards; found ${await cards.count()}`);
        assert((await count(ctx, 'details.tool')) === 1, 'only the Bash call is a tool row');
        assert(/1 tool call\b/.test((await text(ctx, '.tool-group-head')).join(' ')), 'the tool group counts the Bash call alone');
        // The declined one: not approved, with the note, and nothing that reads as a failure.
        const declined = (await cards.nth(0).innerText()).replace(/\s+/g, ' ');
        assert(/Plan not approved/.test(declined) && declined.includes(`You said: ${PLAN_NOTE}`), `the declined card reads "${declined}"`);
        assert(!/Failed/.test(declined), 'the declined plan does not read as failed');
        assert((await count(ctx, '.failed-count, .status.error')) === 0, 'no failed or declined tool marks');
        // The approved one: the plan as markdown, and the mode the session went on in.
        const approved = cards.nth(1);
        assert((await approved.locator('.perm-plan h1').innerText()).trim() === 'Greeting', 'the plan heading is drawn as a heading');
        assert((await approved.locator('.perm-plan strong').innerText()).trim() === 'hello', 'the plan is drawn as markdown');
        assert(/Plan approved: Claude went on in Auto/.test(await approved.locator('.perm-outcome').innerText()), 'the card says it was approved, and into which mode');
        // Hiding tool calls leaves the plans.
        const frame = await page(ctx);
        try {
          await frame.click('.hero .switch');
          await waitFor('the tool calls to hide', async () => !(await (await page(ctx)).isVisible('.tool-group')));
          assert(await (await page(ctx)).locator('.logged-plan').nth(1).isVisible(), 'the plan stays when the tool calls hide');
        } finally {
          const again = await page(ctx);
          if (await again.$eval('body', (b) => b.classList.contains('hide-tools'))) await again.click('.hero .switch');
        }
        await waitFor('the tool calls to show again', async () => (await page(ctx)).isVisible('.tool-group'));
      },
    },
    {
      name: 'transcript-edit-line-numbers',
      prompt: PATCH_PROMPT,
      log: (info) => logOf(info, (log) => patchLog(info.cwd, log)),
      async run(ctx) {
        await openTranscript(ctx);
        const row = (i) => page(ctx).then((f) => f.locator('details.tool').nth(i));
        const open = async (i) => {
          await (await row(i)).locator('summary').click();
          await waitFor(`tool row ${i + 1} to open`, async () => (await row(i)).evaluate((el) => el.open));
          return (await row(i)).locator('.line-diff');
        };
        // The logged hunks, as a unified diff: context, removed and added lines, the file's line numbers in a gutter.
        const diff = await open(0);
        const lines = await diff.locator('tr').evaluateAll((trs) => trs.map((tr) => [tr.className, ...[...tr.cells].map((c) => c.textContent)].join('|')));
        const expected = [
          'ctx|41|41| |export function start() {',
          'ctx|42|42| |  const app = createApp();',
          'ctx|43|43| |  app.use(logger());',
          'del|44||-|  const port = 3000;',
          'add||44|+|  const port = Number(process.env.PORT ?? 3000);',
          'ctx|45|45| |  app.listen(port);',
          'ctx|46|46| |  return app;',
          'ctx|47|47| |}',
          'gap|⋯',
          'ctx|120|120| |// Routes',
          "add||121|+|app.get('/health', ok);",
          "ctx|121|122| |app.get('/users', listUsers);",
          "ctx|122|123| |app.get('/orders', listOrders);",
        ];
        assert(JSON.stringify(lines) === JSON.stringify(expected), `the edit's rows should be ${JSON.stringify(expected)}; they are ${JSON.stringify(lines)}`);
        // What the added line put around the kept "3000;" is marked.
        const words = await diff.locator('.w').evaluateAll((els) => els.map((e) => [e.closest('tr').className, e.textContent]));
        assert(JSON.stringify(words) === JSON.stringify([['add', 'Number(process.env.PORT ?? '], ['add', ')']]), `the changed words should be marked; they are ${JSON.stringify(words)}`);
        // The colours are the diff editor's.
        const colours = await diff.evaluate((el) => {
          const bg = (sel) => getComputedStyle(el.querySelector(sel)).backgroundColor;
          return { del: bg('tr.del'), add: bg('tr.add'), ctx: bg('tr.ctx'), word: bg('tr.add .w') };
        });
        assert(colours.del !== colours.ctx && colours.add !== colours.ctx && colours.del !== colours.add && colours.word !== colours.add, `removed, added and context lines, and a changed word, each have their own colour; they are ${JSON.stringify(colours)}`);
        // A long change shows its first rows and says how many lines are left out.
        const long = await open(1);
        assert((await long.locator('tr').count()) === 200, 'a long diff shows 200 rows');
        const more = await (await row(1)).locator('.diff-more').innerText();
        assert(/… 41 more lines/.test(more), `the clipped diff should say 41 more lines; it says "${more}"`);
        assert(/−1 \+240/.test(await (await row(1)).locator('.pane-label').first().innerText()), 'the label counts the lines removed and added');
      },
    },
    {
      name: 'transcript-write-rows',
      prompt: WRITE_PROMPT,
      log: (info) => logOf(info, (log) => writeLog(info.cwd, log)),
      async run(ctx) {
        await openTranscript(ctx);
        const row = (i) => page(ctx).then((f) => f.locator('details.tool').nth(i));
        const rowsOf = async (i) => {
          await (await row(i)).locator('summary').click();
          await waitFor(`tool row ${i + 1} to open`, async () => (await row(i)).evaluate((el) => el.open));
          return (await row(i)).locator('.line-diff tr').evaluateAll((trs) => trs.map((tr) => [tr.className, ...[...tr.cells].map((c) => c.textContent)].join('|')));
        };
        // A Write that created its file: its content, every line added, numbered from 1.
        const created = await rowsOf(0);
        const expected = ['add||1|+|# Release notes', 'add||2|+|', 'add||3|+|- Faster start-up', 'add||4|+|- A health check'];
        assert(JSON.stringify(created) === JSON.stringify(expected), `the new file should show as ${JSON.stringify(expected)}; it shows ${JSON.stringify(created)}`);
        // One that overwrote it: its diff against the file before, from the log.
        const overwrote = await rowsOf(1);
        const diff = ['ctx|1|1| |# Release notes', 'ctx|2|2| |', 'ctx|3|3| |- Faster start-up', 'del|4||-|- A health check', 'add||4|+|- A /health check'];
        assert(JSON.stringify(overwrote) === JSON.stringify(diff), `the overwrite should show as ${JSON.stringify(diff)}; it shows ${JSON.stringify(overwrote)}`);
        // Neither shows its input as JSON any more.
        assert(!/"content":/.test(await (await row(0)).locator('.tool-body').innerText()), 'the new file is not shown as its JSON input');
      },
    },
    {
      // Open diff on an edit's row (SA-168): VS Code's text diff editor beside the transcript, with no git and no file
      // on disk. With the file before logged, the whole file before and after; without it, the changed text alone.
      name: 'transcript-open-edit-diff',
      prompt: EDIT_DIFF_PROMPT,
      log: (info) => logOf(info, (log) => editDiffLog(info.cwd, log)),
      async run(ctx) {
        await openTranscript(ctx);
        const openDiff = async (i, title) => {
          const row = (await page(ctx)).locator('details.tool').nth(i);
          await row.locator('summary').click();
          await waitFor(`tool row ${i + 1} to open`, async () => row.evaluate((el) => el.open));
          await row.locator('button[data-cmd="openEditDiff"]').click();
          const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: title });
          await waitFor(`the diff tab "${title}" to open`, async () => (await diffTab.count()) === 1, 10_000);
        };
        // Each check reads the diff editor whose tab has the title just opened, not the first one in the window: until
        // SA-268, a second Open diff that reached the extension before VS Code's 250 ms check of the webview's focus
        // opened in a third group, beside the first diff's (SA-263).
        // The two sides of a diff editor are also filled separately, so the left side is waited for, not read once: read
        // once, a reused tab can still show the previous diff there (SA-224).
        const leftSide = async (title, what, ok) => {
          let last = '';
          try {
            await waitFor(what, async () => ok((last = await textDiffOriginal(ctx.page, title))), 10_000);
          } catch (err) {
            err.message += `; the left side shows ${JSON.stringify(last)}`;
            throw err;
          }
        };
        const first = 'app.ts, edit 1 of 2';
        await openDiff(0, first);
        await waitFor('a text diff editor with the file after the edit on its right', () => textDiffShows(ctx.page, 'const port = 8080;', first), 10_000);
        // The whole file: a line the edit did not touch is on both sides.
        await textDiffShows(ctx.page, '// a line far from the change', first);
        await leftSide(first, 'the left side to be the whole file before the edit', (t) => t.includes('const port = 3000;') && t.includes('// a line far from the change'));
        // The second edit's log has no file before: the old text against the new text alone, and the title says so.
        const second = 'app.ts, edit 2 of 2, changed text only';
        await openDiff(1, second);
        await waitFor("a text diff editor with the edit's new text on its right", () => textDiffShows(ctx.page, 'export const name = "server";', second), 10_000);
        await leftSide(second, 'the left side to be the replaced text alone', (t) => t.includes('export const name = "app";') && !t.includes('const port'));
      },
    },
    {
      // A diff opened from the transcript while VS Code still has the last diff's group as the active one goes beside
      // the transcript all the same, in place of that diff, not in a third group (SA-268). VS Code makes a clicked
      // webview's group active only once a check it runs every 250 ms sees the click, so a second Open diff clicked
      // straight after the first can reach the extension first. The second and third clicks here are the button's own
      // click() in the page, which sends the same message and never gives the page the focus, so VS Code never sees
      // them and the first diff's group stays the active one: the case a quick click hits now and then, every time.
      name: 'transcript-edit-diff-beside-transcript',
      prompt: EDIT_DIFF_AGAIN_PROMPT,
      log: (info) => logOf(info, (log) => editDiffLog(info.cwd, log, EDIT_DIFF_AGAIN_PROMPT)),
      async run(ctx) {
        await openTranscript(ctx);
        const frame = await page(ctx);
        // Session details' Show this session's edits on app.ts. The panel stays shut, since in a narrow window it lies
        // over the rows: the button's click() needs no panel open.
        const changed = frame.locator('details[data-section="changed"] li.has-actions', { hasText: 'app.ts' });
        await waitFor('the changed file app.ts', async () => (await changed.count()) === 1);
        // Both edit rows open, so their Open diff buttons are there.
        const rows = frame.locator('details.tool');
        for (const i of [0, 1]) {
          await rows.nth(i).locator('summary').click();
          await waitFor(`tool row ${i + 1} to open`, async () => rows.nth(i).evaluate((el) => el.open));
        }
        /** Each editor group, left to right: its tabs' titles and whether it is the active group. */
        const groups = () =>
          ctx.page.evaluate(() =>
            [...document.querySelectorAll('.part.editor .editor-group-container')].map((g) => ({
              active: g.classList.contains('active'),
              tabs: [...g.querySelectorAll('.tabs-container .tab')].map((t) => (t.textContent || '').trim()),
            })),
          );
        /** Waits for the diff titled `title` to be the one tab of a second group, beside the transcript's, and no third. */
        const besideTranscript = async (title, what) => {
          let last = [];
          await waitFor(what, async () => {
            last = await groups();
            return last.length === 2 && last[0].tabs.some((t) => t.includes(ctx.title)) && last[1].tabs.length === 1 && last[1].tabs[0].includes(title);
          }, 10_000).catch((err) => {
            throw new Error(`${err.message}; the editor groups: ${JSON.stringify(last)}`);
          });
        };
        // The first Open diff, a real click: the diff opens beside the transcript and its group becomes the active one.
        const first = 'app.ts, edit 1 of 2';
        await rows.nth(0).locator('button[data-cmd="openEditDiff"]').click();
        await besideTranscript(first, 'the first diff to open beside the transcript');
        await waitFor("the first diff's group to be the active one", async () => (await groups())[1]?.active === true);
        await waitFor("the first diff's text", () => textDiffShows(ctx.page, 'const port = 8080;', first), 10_000);
        // Show this session's edits on app.ts, with the first diff's group still the active one.
        const whole = 'app.ts (before the session) ↔ after its 2 changes';
        await changed.locator('button[data-cmd="showEdits"]').evaluate((b) => b.click());
        await besideTranscript(whole, "the file's whole change to take the first diff's place");
        assert((await groups())[1].active, "the whole change's group is the active one");
        await waitFor("the whole change's text", () => textDiffShows(ctx.page, 'export const name = "server";', whole), 10_000);
        // And the second edit's Open diff, on a row already open.
        const second = 'app.ts, edit 2 of 2, changed text only';
        await rows.nth(1).locator('button[data-cmd="openEditDiff"]').evaluate((b) => b.click());
        await besideTranscript(second, "the second diff to take the whole change's place");
        await waitFor("the second diff's text", () => textDiffShows(ctx.page, 'export const name = "server";', second), 10_000);
      },
    },
    {
      // The same on a .md file while *.md opens in the markdown preview: a text diff all the same (SA-172).
      name: 'transcript-open-edit-diff-markdown',
      prompt: EDIT_DIFF_MD_PROMPT,
      log: (info) => logOf(info, (log) => writeLog(info.cwd, log, EDIT_DIFF_MD_PROMPT)),
      async run(ctx) {
        await withEditorAssociations(ctx, MARKDOWN_PREVIEW, async () => {
          await openTranscript(ctx);
          // The Write that overwrote NOTES.md, which logs the file before it.
          const row = (await page(ctx)).locator('details.tool').nth(1);
          await row.locator('summary').click();
          await waitFor('the Write row to open', async () => row.evaluate((el) => el.open));
          await row.locator('button[data-cmd="openEditDiff"]').click();
          const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: 'NOTES.md, edit 2 of 2' });
          await waitFor('the diff tab to open', async () => (await diffTab.count()) === 1, 10_000);
          await waitFor('a text diff editor with the new line on its right', () => textDiffShows(ctx.page, '- A /health check'), 10_000);
          assert((await textDiffOriginal(ctx.page)).includes('- A health check'), 'the left side should be the file before the Write');
          assert(!(await markdownPreviewOpen(ctx.page)), 'a markdown preview opened for the diff');
        });
      },
    },
    {
      name: 'transcript-jump-to-latest',
      prompt: 'E2E transcript jump to latest',
      log: (info) => logOf(info, (log) => {
        log.user(0, 'E2E transcript jump to latest');
        log.text(5, `A long answer.\n\n${filler()}\n\nThe very last line.`);
      }),
      async run(ctx) {
        await openTranscript(ctx);
        // A transcript opens at the latest message, like a chat.
        await waitFor('the page to open at its bottom', async () => (await fromBottom(ctx)) <= 80);
        assert(!(await (await page(ctx)).$eval('#jump', (b) => b.classList.contains('visible'))), 'no jump button while at the bottom');
        await scrollPage(ctx, 0);
        await waitFor('the jump button to show once scrolled up', async () => (await page(ctx)).$eval('#jump', (b) => b.classList.contains('visible')));
        await (await page(ctx)).click('#jump');
        await waitFor('the page to be back at its bottom', async () => (await fromBottom(ctx)) <= 80);
        await waitFor('the jump button to go', async () => !(await (await page(ctx)).$eval('#jump', (b) => b.classList.contains('visible'))));
      },
    },
    {
      name: 'transcript-prompt-images',
      prompt: 'E2E transcript prompt images',
      log: (info) => logOf(info, (log) => {
        const image = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
        log.user(0, [{ type: 'text', text: 'E2E transcript prompt images' }, image(PROMPT_PNG)]);
        log.text(5, `A long answer.\n\n${filler(150)}`);
        // Pasted in the terminal: the text marks where it went. The second image's data is not base64.
        log.user(20, [{ type: 'text', text: 'These two, [Image #2] and [Image #3]' }, image(PROMPT_PNG), image('not base64!')]);
        log.text(25, 'Only the first one opens.');
      }),
      async run(ctx) {
        await openTranscript(ctx);
        await waitFor('the page to open at its bottom', async () => (await fromBottom(ctx)) <= 80);
        /** Each thumbnail as the page shows it: its src once loaded, "" while not, "[image]" once it fell back. */
        const shown = async () =>
          (await page(ctx)).$$eval('.msg.user .prompt-images', (rows) =>
            rows.map((row) => [...row.children].map((el) => (el.matches('.prompt-image-missing') ? el.textContent : el.querySelector('img')?.getAttribute('src') || ''))),
          );
        const src = `data:image/png;base64,${PROMPT_PNG}`;
        // The images in view load; the one that cannot be read is the placeholder; the first prompt's, far above, waits.
        await waitFor('the last prompt\'s images', async () => JSON.stringify((await shown())[1]) === JSON.stringify([src, '[image]']), 10_000);
        assert(JSON.stringify((await shown())[0]) === JSON.stringify(['']), `the first prompt's image loaded before it was in view: ${JSON.stringify(await shown())}`);
        assert(!(await text(ctx, '.msg.user .bubble')).some((t) => t.includes('[image]') && t.includes('E2E transcript prompt images')), 'the placeholder showed beside the thumbnail');
        // Scrolled up to it, it loads.
        await scrollPage(ctx, 0);
        await waitFor('the first prompt\'s image once in view', async () => JSON.stringify((await shown())[0]) === JSON.stringify([src]), 10_000);
        // A click opens it full size; Escape closes it.
        await (await page(ctx)).click('.msg.user .prompt-image.loaded');
        await waitFor('the image full size', async () => (await (await page(ctx)).evaluate(() => document.querySelector('.image-overlay img')?.getAttribute('src'))) === src, 5_000);
        await (await page(ctx)).press('.image-overlay', 'Escape');
        await waitFor('Escape to close it', async () => (await count(ctx, '.image-overlay')) === 0, 5_000);
        assert((await (await page(ctx)).$$eval('.msg.user .prompt-image-missing', (els) => els.length)) === 1, 'only the unreadable image is the placeholder');
        assert((await scrolledWebviews(ctx.page)).length === 0, `a box around a webview was left scrolled: ${JSON.stringify(await scrolledWebviews(ctx.page))}`);
      },
    },
    {
      // The page keeps at most 60 images: past that, the least recently shown one out of view is let go, and asked for
      // again when it comes back (SA-111).
      name: 'transcript-prompt-image-cache-count',
      prompt: 'E2E transcript prompt image cache count',
      log: (info) => logOf(info, (log) => {
        const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PROMPT_PNG } };
        for (let i = 0; i < IMAGE_CACHE_PROMPTS; i++) {
          log.user(i * 10, [{ type: 'text', text: i ? `Image prompt ${i}` : 'E2E transcript prompt image cache count' }, image]);
          // Tall enough that only one thumbnail is near the view at a time; the last is short, so the page opens on it.
          log.text(i * 10 + 5, i < IMAGE_CACHE_PROMPTS - 1 ? `Reply ${i}.\n\n${filler()}` : `Reply ${i}.`);
        }
      }),
      async run(ctx) {
        await openTranscript(ctx);
        await waitFor('the page to open at its bottom', async () => (await fromBottom(ctx)) <= 80);
        assert((await count(ctx, '.prompt-image[data-image]')) === IMAGE_CACHE_PROMPTS, 'a thumbnail per prompt');
        // Opened at the bottom, the last one loads; then each one above, one at a time, up to the first.
        await waitFor('the last thumbnail', async () => JSON.stringify(await loadedThumbs(ctx)) === JSON.stringify([IMAGE_CACHE_PROMPTS - 1]), 10_000);
        for (let i = IMAGE_CACHE_PROMPTS - 2; i >= 0; i--) {
          await scrollToThumb(ctx, i);
          await waitFor(`thumbnail ${i} to load`, async () => (await loadedThumbs(ctx)).includes(i), 10_000);
        }
        // 64 shown, 60 kept: the four shown first (the bottom ones) were let go, and no other.
        const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);
        await waitFor('the four shown first to be let go', async () => JSON.stringify(await loadedThumbs(ctx)) === JSON.stringify(range(0, 60)), 5_000);
        // Back at the bottom, the last one is asked for again and loads; the least recently shown left (59) goes.
        await scrollPage(ctx, 'end');
        await waitFor('the last thumbnail to load again', async () => (await loadedThumbs(ctx)).includes(IMAGE_CACHE_PROMPTS - 1), 10_000);
        await waitFor('the least recently shown to go', async () => JSON.stringify(await loadedThumbs(ctx)) === JSON.stringify([...range(0, 59), IMAGE_CACHE_PROMPTS - 1]), 5_000);
        assert((await count(ctx, '.prompt-image-missing')) === 0, 'an image let go is not the placeholder');
        assert((await scrolledWebviews(ctx.page)).length === 0, `a box around a webview was left scrolled: ${JSON.stringify(await scrolledWebviews(ctx.page))}`);
      },
    },
    {
      // The page keeps at most 48 M characters of images, and never lets go of one in view to get under it (SA-111).
      name: 'transcript-prompt-image-cache-size',
      prompt: 'E2E transcript prompt image cache size',
      log: (info) => logOf(info, (log) => {
        const image = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
        log.user(0, [{ type: 'text', text: 'E2E transcript prompt image cache size' }, image(PROMPT_PNG)]);
        log.text(5, `A small one first.\n\n${filler()}`);
        // Two side by side, over the cap together: in view at once, both stay.
        log.user(10, [{ type: 'text', text: 'Two large ones' }, image(LARGE_PNG_DATA()), image(LARGE_PNG_DATA())]);
        log.text(15, 'Both large.');
      }),
      async run(ctx) {
        await openTranscript(ctx);
        await waitFor('the page to open at its bottom', async () => (await fromBottom(ctx)) <= 80);
        // Both large ones load, though together they are over the cap: they are in view.
        await waitFor('both large images', async () => JSON.stringify(await loadedThumbs(ctx)) === JSON.stringify([1, 2]), 60_000);
        // Up at the small one: it loads, and the large one shown first is let go to get under the cap; the other stays.
        await scrollToThumb(ctx, 0);
        await waitFor('the small image', async () => (await loadedThumbs(ctx)).includes(0), 10_000);
        const kept = await waitFor('one large image to be let go', async () => {
          const loaded = await loadedThumbs(ctx);
          return loaded.length === 2 && loaded[0] === 0 ? loaded : null;
        }, 5_000);
        const gone = kept[1] === 1 ? 2 : 1;
        // Back down: the one let go is asked for again and loads; now the small one, out of view, is the one let go.
        await scrollPage(ctx, 'end');
        await waitFor(`large image ${gone} to load again`, async () => JSON.stringify(await loadedThumbs(ctx)) === JSON.stringify([1, 2]), 60_000);
        assert((await count(ctx, '.prompt-image-missing')) === 0, 'an image let go is not the placeholder');
        assert((await scrolledWebviews(ctx.page)).length === 0, `a box around a webview was left scrolled: ${JSON.stringify(await scrolledWebviews(ctx.page))}`);
      },
    },
    {
      name: 'transcript-mid-turn-and-session-messages',
      prompt: SPECIAL_PROMPT,
      log: (info) => logOf(info, specialLog),
      async run(ctx) {
        await openTranscript(ctx);
        // A prompt typed while Claude worked shows with the "sent mid-turn" pill.
        const user = await text(ctx, '.msg.user');
        const mid = user.find((t) => t.includes(MID_TURN));
        assert(mid, `the mid-turn prompt should show; the prompts are ${JSON.stringify(user)}`);
        assert(/sent mid-turn/.test(mid), `the mid-turn prompt should carry the "sent mid-turn" pill: "${mid}"`);
        const first = user.find((t) => t.includes(SPECIAL_PROMPT));
        assert(first && !/sent mid-turn/.test(first), 'the typed first prompt has no mid-turn pill');
        // Another session's message is a card of its own, with its sender.
        const peer = (await text(ctx, '.msg.peer'))[0];
        assert(peer, 'a session message card shows');
        assert(/Docs Lead/.test(peer) && /session message/.test(peer) && /link the notes from the README/.test(peer), `the card should name its sender and carry the text: "${peer}"`);
        assert((await count(ctx, '.msg.peer .avatar')) === 1, 'the card has the sender avatar');
      },
    },
    {
      name: 'transcript-subagent-run',
      prompt: RUN_PROMPT,
      log: (info) => logOf(info, runLog),
      files: runFiles,
      async run(ctx) {
        await openTranscript(ctx);
        const card = (await text(ctx, '.msg.subagent'))[0];
        assert(card && /Check the release/.test(card), `the subagent's block should show in the session: "${card}"`);
        assert((await text(ctx, '.msg.subagent .subagent-open'))[0] === 'Open run', 'the block has an Open run button');
        // A finished run in a session read from its log: the model and effort its own log records (SA-278).
        const model = await (await page(ctx)).$eval('.msg.subagent .msg-meta .subagent-model', (m) => ({ text: m.textContent, tip: m.getAttribute('data-tip') })).catch(() => null);
        assert(
          model?.text === 'Sonnet · high' && model.tip === 'Model: claude-sonnet-5-5 · Effort: high (its latest request)',
          `the card's model and effort: ${JSON.stringify(model)}`,
        );
        await (await page(ctx)).click('.msg.subagent .subagent-open');
        // The run opens as a transcript of its own log, with no message box.
        const run = await frameWith(ctx.page, 'body.subagent-run', 'the subagent run');
        assert(/Checked every item on the release list/.test(await run.innerText('.conversation')), "the run shows the subagent's own log");
        // Its header carries the same model and effort chip as its card, with the same tooltip (SA-281).
        const header = await run.$eval('.hero .chips .subagent-model', (m) => ({ text: m.textContent, tip: m.getAttribute('data-tip'), after: m.previousElementSibling?.className })).catch(() => null);
        assert(
          header?.text === model.text && header.tip === model.tip && header.after === 'chip agent',
          `the run's header shows its card's model and effort after the agent type: ${JSON.stringify(header)}`,
        );
        assert(!(await run.$('#composer')), 'a run has no message box to send to');
        assert((await run.textContent('.topbar-actions [data-cmd="openParent"]')).includes('Back to session'), 'the run has a Back to session button');
        await run.click('.topbar [data-cmd="openParent"]');
        // Back at the session itself.
        const back = await transcript(ctx);
        assert(await back.$('#composer'), 'Back to session shows the session with its message box');
        assert(/A subagent checks the release first/.test(await back.innerText('.conversation')), 'the session is back');
      },
    },
    {
      // SA-785: a fork has the call of a subagent the original ran, and the run's log stays in the original's folder.
      name: 'transcript-subagent-run-in-fork',
      prompt: FORK_RUN_PROMPT,
      log: (info) => logOf(info, (log) => runLog(log, FORK_RUN_PROMPT)),
      files: runFiles,
      async run(ctx) {
        const original = logPath(ctx.s, ctx.id);
        const fork = { ...ctx, id: `f0f0f0f0${ctx.id.slice(8)}`, title: 'E2E the fork with a copied run' };
        const own = [
          { type: 'derived-from', v: 1, sessionId: fork.id, sessions: [{ type: 'claude_code_session', id: ctx.id, via: 'fork' }] },
          { type: 'custom-title', sessionId: fork.id, customTitle: fork.title },
        ];
        const copied = readFileSync(original, 'utf8').split(ctx.id).join(fork.id);
        writeFileSync(path.join(path.dirname(original), `${fork.id}.jsonl`), own.map((r) => JSON.stringify(r) + '\n').join('') + copied);
        await waitFor("the fork's card", async () => (await (await sidebar(fork)).$$(`.card[data-id$=":${fork.id}"]`)).length === 1, 20_000);
        await openTranscript(fork);
        assert((await text(fork, '.msg.subagent .subagent-open'))[0] === 'Open run', "the copied run's block has no Open run button in the fork");
        assert((await text(fork, '.msg.subagent .msg-meta .subagent-model'))[0] === 'Sonnet · high', "the block does not show the run's model and effort");
        assert((await count(fork, `.subagent-row[data-agent="${AGENT}"]`)) === 1, "the run's row in Session details does not open it");
        await (await page(fork)).click('.msg.subagent .subagent-open');
        const run = await frameWith(ctx.page, 'body.subagent-run', 'the subagent run');
        assert(/Checked every item on the release list/.test(await run.innerText('.conversation')), "the run does not show the subagent's own log");
        assert((await run.innerText('.chip.parent')).trim() === fork.title, 'the way back does not name the fork');
        await run.click('.topbar [data-cmd="openParent"]');
        assert(await (await transcript(fork)).$('#composer'), 'Back to session does not show the fork again');
      },
    },
    {
      name: 'transcript-search-highlights',
      prompt: SEARCH_PROMPT,
      log: (info) => logOf(info, searchLog),
      async run(ctx) {
        const side = await sidebar(ctx);
        try {
          await side.fill('#q', NEEDLE);
          // Only this session's transcript has the word; the other cards drop out once the results are in.
          await waitFor('the search to narrow the sessions to this one', async () => {
            const ids = await (await sidebar(ctx)).$$eval('.card', (cs) => cs.map((c) => c.dataset.id));
            return ids.length === 1 && ids[0].endsWith(`:${ctx.id}`);
          });
          // The reset before the scenario left no tab to reuse, so the click opens a new one.
          assert((await ctx.page.locator('.part.editor .tabs-container .tab').count()) === 0, 'the editor area is empty before the click');
          // The workbench's own focus on the new tab is taken away, as it is lost when it lands before the page has
          // loaded, so only the extension's re-focus can give the tab the keyboard (SA-276).
          const focusTaken = await loseNextWebviewFocus(ctx);
          const clicked = Date.now();
          await (await sidebar(ctx)).click(`.card[data-id$=":${ctx.id}"]`);
          await frameWith(ctx.page, `body[data-session*="${ctx.id}"][data-highlight]`, 'the transcript opened from the search');
          await waitFor('the matches to be marked', async () => (await count(ctx, 'mark.hit')) === 3);
          const marked = await text(ctx, 'mark.hit');
          assert(marked.every((m) => m.toLowerCase() === NEEDLE), `every match is the searched word: ${JSON.stringify(marked)}`);
          assert((await text(ctx, '.findbar .find-count'))[0] === '1 of 3', 'the find bar starts at the first match');
          assert((await count(ctx, 'mark.hit.current')) === 1 && (await (await page(ctx)).$eval('mark.hit', (m) => m.classList.contains('current'))), 'the first match is the current one');
          assert(await inView(ctx, 'mark.hit', 0), 'the page opens at the first match');
          assert(!(await inView(ctx, 'mark.hit', 2)), 'the last match is further down, out of view');
          assert((await count(ctx, 'details.tool mark.hit')) === 0, 'a match inside a tool call is not marked');
          // F3 and Shift+F3 move between matches. The transcript opened into an empty editor area, so it is a new tab,
          // and a new tab takes the keyboard once its page has loaded: no click into the page first (SA-61). If another
          // window took the OS focus meanwhile, waitForKeyboard takes it back (SA-274).
          await waitForKeyboard(ctx, () => page(ctx), 'the new transcript tab to take the keyboard', clicked);
          // The focus taken away was the workbench's, before the page loaded, not the extension's re-focus after it.
          const taken = await focusTaken();
          const loaded = events(ctx.s).filter((e) => e.event === 'focus-on-load' && e.session === ctx.id && e.t >= clicked).at(0);
          assert(taken !== null, 'the workbench focused the new tab before its page loaded');
          assert(loaded?.refocused === true, `the extension focused the tab again once its page loaded: ${JSON.stringify(loaded ?? 'not recorded')}`);
          assert(taken <= loaded.t, `the focus taken away came before the page loaded (${taken - loaded.t} ms after)`);
          const which = async () => (await text(ctx, '.findbar .find-count'))[0];
          const press = async (key) => (await page(ctx)).press('body', key);
          await press('F3');
          await waitFor('F3 to move to the second match', async () => (await which()) === '2 of 3');
          assert(await inView(ctx, 'mark.hit', 1), 'the second match is scrolled into view');
          assert(await (await page(ctx)).$$eval('mark.hit', (ms) => ms[1].classList.contains('current') && !ms[0].classList.contains('current')), 'the current mark moves');
          await press('F3');
          await waitFor('F3 to move to the third match', async () => (await which()) === '3 of 3');
          await press('F3');
          await waitFor('F3 to wrap to the first match', async () => (await which()) === '1 of 3');
          await press('Shift+F3');
          await waitFor('Shift+F3 to wrap back to the last match', async () => (await which()) === '3 of 3');
          assert(await inView(ctx, 'mark.hit', 2), 'Shift+F3 scrolls the last match into view');
          // Moving between matches scrolls the page alone, never VS Code's box around the webview (SA-69).
          const boxes = await scrolledWebviews(ctx.page);
          assert(!boxes.length, `F3 left the workbench's box around a webview scrolled: ${JSON.stringify(boxes)}`);
          // Escape clears the marks.
          await press('Escape');
          await waitFor('Escape to clear the highlights', async () => (await count(ctx, 'mark.hit')) === 0 && (await count(ctx, '.findbar')) === 0);
        } finally {
          await (await sidebar(ctx)).fill('#q', '').catch(() => undefined);
        }
      },
    },
    {
      // The session goes on while its transcript is open from a search: the messages drawn then are marked too (SA-758).
      name: 'transcript-search-marks-while-growing',
      prompt: MARKED_PROMPT,
      log: (info) => logOf(info, markedLog),
      async run(ctx) {
        try {
          await (await sidebar(ctx)).fill('#q', MARKED_WORD);
          await waitFor('the search to narrow the sessions to this one', async () => {
            const ids = await (await sidebar(ctx)).$$eval('.card', (cs) => cs.map((c) => c.dataset.id));
            return ids.length === 1 && ids[0].endsWith(`:${ctx.id}`);
          });
          await (await sidebar(ctx)).click(`.card[data-id$=":${ctx.id}"]`);
          await frameWith(ctx.page, `body[data-session*="${ctx.id}"][data-highlight]`, 'the transcript opened from the search');
          await waitFor('the matches to be marked', async () => (await count(ctx, 'mark.hit')) === 3);
          const which = async () => (await text(ctx, '.findbar .find-count'))[0];
          /** The place of the current match among the marks, or -1 with none or several. */
          const currentAt = async () =>
            (await page(ctx)).$$eval('mark.hit', (ms) => (ms.filter((m) => m.classList.contains('current')).length === 1 ? ms.findIndex((m) => m.classList.contains('current')) : -1));
          const press = async (sel) => (await page(ctx)).click(`.findbar [data-find="${sel}"]`);
          // Onto the last match, in the reply that is about to grow.
          await press('prev');
          await waitFor('the last match to be the current one', async () => (await which()) === '3 of 3');
          await (await page(ctx)).evaluate(() => {
            window.__e2eKept = true;
            window.__e2eReply = document.querySelector('mark.hit.current').closest('.block');
          });

          // More of that reply, which draws its whole message again, and two new messages.
          const log = logs.get(ctx.id);
          const from = log.lines.length;
          log.text(30, `One more note on ${MARKED_WORD}.`);
          log.user(100, `Does ${MARKED_WORD} retry?`);
          log.text(105, 'It does, twice.');
          log.flush(ctx.s, from);
          await waitFor('the new messages to appear', async () => (await text(ctx, '.conversation')).join(' ').includes('It does, twice.'), 20_000);
          const frame = await page(ctx);
          assert(await frame.evaluate(() => window.__e2eKept === true && !window.__e2eReply.isConnected), 'the reply was not drawn again in place');
          await waitFor('the matches in what was drawn to be marked', async () => (await count(ctx, 'mark.hit')) === 5, 5_000).catch(async (err) => {
            throw new Error(`${err.message} (${await count(ctx, 'mark.hit')} marked, the bar says ${await which()})`);
          });
          const marked = await text(ctx, 'mark.hit');
          assert(marked.every((m) => m === MARKED_WORD), `every mark is the searched word: ${JSON.stringify(marked)}`);
          assert((await which()) === '3 of 5', `the bar counts every match, still on the third: ${await which()}`);
          assert((await currentAt()) === 2, `the match the reader was on is still the current one: ${await currentAt()}`);

          // The new marks can be stepped to, in their order on the page.
          await press('next');
          await waitFor('Next to move to the fourth match', async () => (await which()) === '4 of 5');
          assert((await currentAt()) === 3, 'the fourth mark on the page is the current one');
          assert(await inView(ctx, 'mark.hit', 3), 'the fourth match is scrolled into view');

          // Cleared, it stays cleared: what is drawn after that has no marks.
          await press('close');
          await waitFor('the marks to clear', async () => (await count(ctx, 'mark.hit')) === 0 && (await count(ctx, '.findbar')) === 0);
          const more = log.lines.length;
          log.text(110, `That is all about ${MARKED_WORD}.`);
          log.flush(ctx.s, more);
          await waitFor('the last text to appear', async () => (await text(ctx, '.conversation')).join(' ').includes('That is all about'), 20_000);
          assert((await count(ctx, 'mark.hit')) === 0, 'a message drawn after the marks were cleared has marks');
        } finally {
          await (await sidebar(ctx)).fill('#q', '').catch(() => undefined);
        }
      },
    },
    {
      name: 'transcript-details-panel',
      prompt: DETAILS_PROMPT,
      log: (info) => logOf(info, detailsLog),
      async run(ctx) {
        await openTranscript(ctx);
        // The panel is docked and open in a wide tab and closed in a narrow one: open it either way.
        if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
        await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
        const section = (id) => `details[data-section="${id}"]`;
        const sectionText = async (id) => (await text(ctx, `${section(id)} .side-row`));
        const countOf = async (id) => (await text(ctx, `${section(id)} summary .side-count`))[0];
        assert((await countOf('changed')) === '2', 'two files changed');
        const files = await sectionText('changed');
        assert(files.some((f) => /app\.ts/.test(f)) && files.some((f) => /plan\.md/.test(f) && /New/.test(f)), `the changed files should list app.ts and the new plan.md: ${JSON.stringify(files)}`);
        assert(/1 of 2 done/.test((await text(ctx, `${section('todos')} summary`))[0]), 'the to-dos count what is done');
        assert((await sectionText('todos')).some((t) => /Write the tests/.test(t)), 'the to-dos are listed');
        assert((await sectionText('skills')).some((t) => /start-change/.test(t)), 'the skill used is listed');
        assert((await countOf('prompts')) === '3', 'three prompts');
        // A section folds closed and open again.
        const folded = async () => (await page(ctx)).$eval(section('changed'), (d) => d.open);
        assert(await folded(), 'the changed-files section starts open');
        await (await page(ctx)).click(`${section('changed')} summary`);
        await waitFor('the section to fold', async () => !(await folded()));
        await (await page(ctx)).click(`${section('changed')} summary`);
        await waitFor('the section to open again', folded);
        // Web starts folded; opening it shows the page that was fetched.
        assert(!(await (await page(ctx)).$eval(section('web'), (d) => d.open)), 'the web section starts folded');
        await (await page(ctx)).click(`${section('web')} summary`);
        await waitFor('the web section to open', async () => (await sectionText('web')).some((t) => /example\.com\/docs/.test(t)));
        await (await page(ctx)).click(`${section('web')} summary`);
        // Clicking a prompt jumps to it.
        assert(!(await inView(ctx, '#msg-0')), 'the first prompt is out of view while the page sits at its end');
        await (await page(ctx)).click(`${section('prompts')} .side-row.prompt >> nth=0`);
        await waitFor('the page to scroll to the first prompt', async () => inView(ctx, '#msg-0'));
        assert(await (await page(ctx)).$eval('#msg-0', (m) => m.classList.contains('flash')), 'the prompt jumped to is flashed');
        // The jump scrolls the page alone, never VS Code's box around the webview (SA-69). The row is an in-page link,
        // and before the page kept the click to itself, VS Code's own handling of it scrolled the box by 4 px.
        const boxes = await scrolledWebviews(ctx.page);
        assert(!boxes.length, `the jump left the workbench's box around a webview scrolled: ${JSON.stringify(boxes)}`);
      },
    },
    {
      // Session details lists what the subagents changed in a closed group of its own (SA-773). Their worktree is gone.
      name: 'transcript-details-by-subagents',
      prompt: BY_SUBAGENTS_PROMPT,
      log: (info) => logOf(info, bySubagentsLog),
      files: bySubagentsFiles,
      async run(ctx) {
        const file = path.join(ctx.s.work, MERGED_FILE);
        writeFileSync(file, 'export const merged = true;\n');
        try {
          await openTranscript(ctx);
          const openSide = async () => {
            if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
            await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
          };
          await openSide();
          const group = 'details[data-section="bySubagents"]';
          assert((await text(ctx, `${group} summary`))[0].replace(/\s+/g, ' ').trim() === `By subagents${BY_SUBAGENTS_FILES + 1}`, `the heading: ${JSON.stringify(await text(ctx, `${group} summary`))}`);
          assert(!(await (await page(ctx)).$eval(group, (d) => d.open)), 'the group starts closed');
          assert((await count(ctx, 'details[data-section="changed"], details[data-section="commits"]')) === 0, "the main thread's lists have the subagent's work");

          // Opening it, and then all its rows, each drawn within a second.
          const took = async (selector) =>
            (await page(ctx)).evaluate(async (sel) => {
              const start = performance.now();
              document.querySelector(sel).click();
              await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
              return performance.now() - start;
            }, selector);
          const visible = () => count(ctx, `${group} li:not([hidden])`);
          const opening = await took(`${group} summary`);
          assert((await visible()) === 9, `eight files and the commit show first: ${await visible()}`);
          const all = await took(`${group} [data-more]`);
          assert((await visible()) === BY_SUBAGENTS_FILES + 1, `every row shows: ${await visible()}`);
          assert(opening < 1000 && all < 1000, `the group took ${Math.round(opening)} ms to open and ${Math.round(all)} ms for all its rows`);

          // A file that went into the project opens there; one that did not is said to be gone.
          const row = (name) => `${group} button.side-row:has(.side-main:text-is("${name}"))`;
          const toast = (words) => ctx.page.locator('.notifications-toasts .notification-toast', { hasText: words });
          const closeToast = async (words) => {
            await toast(words).hover();
            await toast(words).locator('.codicon-notifications-clear').click();
            await waitFor('the message to close', async () => (await toast(words).count()) === 0, 5_000);
          };
          await (await page(ctx)).click(row('part2.ts'));
          await waitFor('the message that the file is gone', async () => (await toast("no longer exists, nor does it in the subagent's worktree").count()) === 1, 10_000);
          await closeToast('no longer exists');
          // So is a commit its repository does not have.
          await (await page(ctx)).click(`${group} button[data-cmd="showCommit"]`);
          await waitFor('the message about the commit', async () => (await toast('Could not show commit abc1234').count()) === 1, 10_000);
          await closeToast('Could not show commit');
          await (await page(ctx)).click(row(MERGED_FILE));
          const opened = ctx.page.locator('.tabs-container .tab', { hasText: MERGED_FILE });
          await waitFor("the project's file to open", async () => (await opened.count()) === 1, 10_000);
        } finally {
          rmSync(file, { force: true });
        }
      },
    },
    {
      // The conversation scrolls in <body>, which stops at a docked Session details panel, so its scrollbar runs down
      // the panel's left edge and the panel's own stays at the window's right: never the two side by side (SA-291).
      // The keys, a jump to a prompt and the jump button work as they did when the window scrolled.
      name: 'transcript-details-scrollbars',
      prompt: SCROLLBARS_PROMPT,
      log: (info) => logOf(info, scrollbarsLog),
      async run(ctx) {
        /** Where the scrollbars and their content are, in the window's pixels. */
        const bars = async () =>
          (await page(ctx)).evaluate(() => {
            const b = document.body;
            const z = Number(b.style.zoom) || 1;
            const side = document.getElementById('side');
            const br = b.getBoundingClientRect();
            const sr = side.getBoundingClientRect();
            const sideBar = (side.offsetWidth - side.clientWidth - side.clientLeft) * z;
            // What is drawn just inside the window's right edge, halfway down: the panel, or the conversation's bar.
            const atEdge = document.elementFromPoint(window.innerWidth - 3, window.innerHeight / 2);
            return {
              width: window.innerWidth,
              docked: b.classList.contains('side-docked'),
              open: b.classList.contains('side-open'),
              rootBar: window.innerWidth - document.documentElement.clientWidth,
              bodyRight: br.right,
              pageBar: (b.offsetWidth - b.clientWidth) * z,
              pageScrolls: b.scrollHeight > b.clientHeight,
              conversationRight: document.querySelector('.conversation').getBoundingClientRect().right,
              fabRight: document.getElementById('jump').getBoundingClientRect().right,
              sideLeft: sr.left,
              sideRight: sr.right,
              sideBar,
              sideScrolls: side.scrollHeight > side.clientHeight,
              edgeInSide: !!atEdge?.closest('#side'),
            };
          });
        let b;
        const near = (a, c) => Math.abs(a - c) <= 1;
        try {
          await openTranscript(ctx);
          await waitFor('the page to open at its bottom', async () => (await fromBottom(ctx)) <= 80);
          // Docked needs 900 of the page's zoomed pixels: zoom out as far as that takes in a narrower tab.
          const width = await (await page(ctx)).evaluate(() => window.innerWidth);
          const dockZoom = Math.min(100, Math.floor((width / 900) * 100));
          assert(dockZoom >= 70, `the transcript tab is ${width}px wide, too narrow to dock Session details even at 70%`);
          if (dockZoom < 100) {
            await zoomSettingTo(ctx, dockZoom);
          }
          if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
          await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
          // Every section open and every list in full, so the panel is long enough to scroll as well.
          await (await page(ctx)).evaluate(() => {
            document.querySelectorAll('#side details').forEach((d) => (d.open = true));
            document.querySelectorAll('#side [data-more]').forEach((m) => m.click());
          });
          await waitFor('the panel to scroll', async () => (b = await bars()).sideScrolls);
          // Just opened, it slides in from the right: measured mid-slide, its left edge is still past the conversation's.
          await waitFor('the panel to finish sliding in', async () => near((b = await bars()).sideRight, b.width));

          // Docked and open: the conversation's bar between the conversation and the panel, the panel's at the right.
          assert(b.docked && b.open && b.pageScrolls, `docked and open, with a conversation that scrolls: ${JSON.stringify(b)}`);
          assert(b.rootBar === 0, `the window itself shows no scrollbar: ${JSON.stringify(b)}`);
          assert(b.pageBar > 0 && near(b.bodyRight, b.sideLeft), `the conversation's scrollbar ends at the panel's left edge: ${JSON.stringify(b)}`);
          assert(b.conversationRight <= b.bodyRight - b.pageBar + 1, `the conversation stays left of its scrollbar: ${JSON.stringify(b)}`);
          assert(b.sideBar > 0 && near(b.sideRight, b.width), `the panel's own scrollbar is at the window's right edge: ${JSON.stringify(b)}`);
          assert(b.sideRight - b.sideLeft - b.sideBar > 100, `the panel's content stands between the two scrollbars: ${JSON.stringify(b)}`);

          // The jump button floats clear of the conversation's scrollbar, and takes the reader back to the bottom.
          await scrollPage(ctx, 0);
          await waitFor('the jump button to show once scrolled up', async () => (await page(ctx)).$eval('#jump', (j) => j.classList.contains('visible')));
          b = await bars();
          assert(b.fabRight <= b.bodyRight - b.pageBar, `the jump button sits left of the conversation's scrollbar: ${JSON.stringify(b)}`);
          await (await page(ctx)).click('#jump');
          await waitFor('the jump button to reach the bottom', async () => (await fromBottom(ctx)) <= 80);

          // The keys scroll the conversation from a click into it, with nothing focused. The title is clicked while in
          // view, so the click scrolls nothing.
          await scrollPage(ctx, 0);
          const clicked = Date.now();
          await (await page(ctx)).click('.hero h1');
          await waitForKeyboard(ctx, () => page(ctx), 'the transcript to have the keyboard', clicked);
          const press = (key) => ctx.page.keyboard.press(key);
          await press('PageDown');
          await waitFor('Page Down to scroll the conversation down', async () => (await scrolledBy(ctx)) > 100, 5_000);
          await press('End');
          await waitFor('End to reach the bottom', async () => (await fromBottom(ctx)) <= 80, 5_000);
          const end = await scrolledBy(ctx);
          await press('PageUp');
          await waitFor('Page Up to scroll the conversation up', async () => (await scrolledBy(ctx)) < end - 100, 5_000);
          await press('Home');
          await waitFor('Home to reach the top', async () => (await scrolledBy(ctx)) < 5, 5_000);
          await press('End');
          await waitFor('End to reach the bottom again', async () => (await fromBottom(ctx)) <= 80, 5_000);
          // From a click into the panel, the keys scroll the panel, as before. The conversation is put partway first: End
          // scrolls smoothly, and its last 80 px, which the wait above lets through, take about 0.2 s more and can
          // count as movement here (SA-650). At its end it also could not show a Page Down that did reach it.
          await scrollPage(ctx, 300);
          const sideTop = () => page(ctx).then((f) => f.evaluate(() => document.getElementById('side').scrollTop));
          await (await page(ctx)).evaluate(() => (document.getElementById('side').scrollTop = 0));
          await (await page(ctx)).click('#side .side-head');
          const pageAt = await scrolledBy(ctx);
          await press('PageDown');
          await waitFor('Page Down to scroll the panel', async () => (await sideTop()) > 50, 5_000);
          const moved = (await scrolledBy(ctx)) - pageAt;
          assert(Math.abs(moved) < 2, `Page Down in the panel moved the conversation by ${moved.toFixed(1)}px, from ${pageAt.toFixed(1)}px`);
          // With the message box focused, the keys leave the keyboard there.
          await (await page(ctx)).focus('#composer-input');
          await press('PageUp');
          await press('Home');
          await new Promise((r) => setTimeout(r, 300));
          assert(await (await page(ctx)).evaluate(() => document.activeElement?.id === 'composer-input'), 'Page Up and Home kept the keyboard in the message box');

          // VS Code's own find (Ctrl+F) is not checked here: in the test window it takes the words but does not move the
          // page, whether the window scrolls (as before SA-291) or <body> does. It is checked by hand.
          await scrollPage(ctx, 'end');

          // A prompt in the panel scrolls the conversation to it, and the panel stays docked and open.
          assert(!(await inView(ctx, '#msg-0')), 'the first prompt is out of view while the page sits at its end');
          await (await page(ctx)).click('#side details[data-section="prompts"] .side-row.prompt >> nth=0');
          await waitFor('the conversation to scroll to the first prompt', async () => inView(ctx, '#msg-0'));
          b = await bars();
          assert(b.docked && b.open, `the jump left the docked panel open: ${JSON.stringify(b)}`);
          const boxes = await scrolledWebviews(ctx.page);
          assert(!boxes.length, `the jump left the workbench's box around a webview scrolled: ${JSON.stringify(boxes)}`);

          // The mouse wheel. Over Session details it scrolls the panel alone: at the panel's end it goes no further, and
          // the conversation stays put, like VS Code's own side panels. Over the small boxes floating on the
          // conversation (the jump button, the find bar) it scrolls the conversation, as it did when the window
          // scrolled (user, SA-291).
          const wheelOver = async (selector) => {
            const box = await (await page(ctx)).locator(selector).boundingBox();
            await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await ctx.page.mouse.wheel(0, 400);
          };
          const movesFrom = (from, what) =>
            waitFor(what, async () => (await scrolledBy(ctx)) > from + 100, 5_000).then(
              () => true,
              () => false,
            );
          await scrollPage(ctx, 300);
          await (await page(ctx)).evaluate(() => {
            const s = document.getElementById('side');
            s.scrollTop = s.scrollHeight;
          });
          const sideEnd = await sideTop();
          let from = await scrolledBy(ctx);
          await wheelOver('#side');
          await new Promise((r) => setTimeout(r, 600));
          assert(Math.abs((await scrolledBy(ctx)) - from) < 2, 'a wheel over the panel at its end left the conversation where it was');
          assert(Math.abs((await sideTop()) - sideEnd) < 2, 'the panel stayed at its end');

          await scrollPage(ctx, 0);
          await waitFor('the jump button to show again', async () => (await page(ctx)).$eval('#jump', (j) => j.classList.contains('visible')));
          from = await scrolledBy(ctx);
          await wheelOver('#jump');
          const jumpWheel = await movesFrom(from, 'a wheel over the jump button to scroll the conversation');

          // A search for a word in the session opens it again with the find bar.
          try {
            await (await sidebar(ctx)).fill('#q', SCROLLBARS_NEEDLE);
            await waitFor('the search to narrow the sessions to this one', async () => {
              const ids = await (await sidebar(ctx)).$$eval('.card', (cs) => cs.map((c) => c.dataset.id));
              return ids.length === 1 && ids[0].endsWith(`:${ctx.id}`);
            });
            await (await sidebar(ctx)).click(`.card[data-id$=":${ctx.id}"]`);
            await frameWith(ctx.page, `body[data-session*="${ctx.id}"][data-highlight]`, 'the transcript opened from the search');
            await waitFor('the find bar to show', async () => (await page(ctx)).isVisible('.findbar'));
          } finally {
            await (await sidebar(ctx)).fill('#q', '').catch(() => undefined);
          }
          await scrollPage(ctx, 0);
          from = await scrolledBy(ctx);
          await wheelOver('.findbar');
          const findWheel = await movesFrom(from, 'a wheel over the find bar to scroll the conversation');
          assert(jumpWheel && findWheel, `a wheel scrolls the conversation over the jump button: ${jumpWheel}, over the find bar: ${findWheel}`);

          // Closed, the conversation's scrollbar is back at the window's right edge.
          if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) {
            await (await page(ctx)).click('#side-toggle');
            await waitFor('the details panel to open again', async () => (await page(ctx)).isVisible('#side-body'));
          }
          await (await page(ctx)).click('#side-close');
          await waitFor('the panel to close', async () => !(b = await bars()).open);
          assert(near(b.bodyRight, b.width) && b.pageBar > 0 && b.rootBar === 0, `closed, the conversation's scrollbar is at the window's edge: ${JSON.stringify(b)}`);

          // Undocked (zoomed so the tab is under 900 of the page's pixels), the open panel covers the conversation and
          // its scrollbar: only the panel's own shows at the right.
          const undockZoom = Math.min(200, Math.ceil((width / 900) * 100) + 10);
          assert(width / (undockZoom / 100) < 900, `the transcript tab is ${width}px wide, too wide to undock Session details even at 200%`);
          await zoomSettingTo(ctx, undockZoom);
          await (await page(ctx)).click('#side-toggle');
          await waitFor('the panel to open over the conversation', async () => {
            b = await bars();
            return b.open && !b.docked;
          });
          await waitFor('the panel to finish sliding in', async () => near((b = await bars()).sideRight, b.width));
          assert(near(b.bodyRight, b.width) && b.edgeInSide, `undocked, the panel covers the conversation's scrollbar: ${JSON.stringify(b)}`);
        } finally {
          await putZoomBack(ctx);
        }
      },
    },
    {
      // The docked Session details panel drags wider by its left edge, and the arrow keys move that edge too. It stays
      // between 300 and what leaves the conversation 600 and the panel half the tab; a narrower tab draws it narrower
      // until it widens again. The width is kept in transcriptDetailsWidth, which a transcript opened later starts at,
      // and a double-click puts it back to 300 (SA-292).
      name: 'transcript-details-resize',
      prompt: RESIZE_PROMPT,
      log: (info) => logOf(info, resizeLog),
      async run(ctx) {
        /** The panel, its handle and the conversation beside it. Widths in the page's pixels, edges in the window's. */
        const state = async () =>
          (await page(ctx)).evaluate(() => {
            const b = document.body;
            const z = Number(b.style.zoom) || 1;
            const side = document.getElementById('side');
            const sash = document.getElementById('side-sash');
            const changed = side.querySelectorAll('details[data-section="changed"] .side-main, details[data-section="changed"] .side-sub');
            return {
              page: window.innerWidth / z,
              docked: b.classList.contains('side-docked'),
              open: b.classList.contains('side-open'),
              width: parseFloat(getComputedStyle(side).width),
              sashShown: getComputedStyle(sash).display !== 'none',
              sashLeft: sash.getBoundingClientRect().left,
              sashRight: sash.getBoundingClientRect().right,
              sideLeft: side.getBoundingClientRect().left,
              bodyRight: b.getBoundingClientRect().right,
              now: Number(sash.getAttribute('aria-valuenow')),
              max: Number(sash.getAttribute('aria-valuemax')),
              cut: [...changed].filter((e) => e.scrollWidth > e.clientWidth + 1).length,
            };
          });
        const near = (a, c, by = 2) => Math.abs(a - c) <= by;
        /** The widest the panel may be drawn in a page this wide. */
        const maxFor = (w) => Math.max(300, Math.floor(Math.min(w - 600, w / 2)));
        const widthInSettings = () => JSON.parse(readFileSync(settingsFile(ctx), 'utf8'))['claudeSessions.transcriptDetailsWidth'];
        /** Zooms the tab so the page is about `w` of its own pixels wide. */
        const zoomTo = async (w) => {
          const width = await (await page(ctx)).evaluate(() => window.innerWidth);
          const level = Math.round((width / w) * 100);
          assert(level >= 70 && level <= 200, `the transcript tab is ${width}px wide: a ${w}px page needs a zoom of ${level}%`);
          await zoomSettingTo(ctx, level);
        };
        /** Drags the handle `by` of the page's pixels to the left (wider), or to the right when negative. */
        const dragBy = async (by) => {
          const box = await (await page(ctx)).locator('#side-sash').boundingBox();
          const z = await zoomOf(ctx);
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          await ctx.page.mouse.move(x, y);
          await ctx.page.mouse.down();
          for (let i = 1; i <= 6; i++) {
            await ctx.page.mouse.move(x - (by * z * i) / 6, y);
            await new Promise((r) => setTimeout(r, 30));
          }
          await ctx.page.mouse.up();
        };
        /** Drags the handle to `x` in the window, as far as the pointer goes in the transcript's own page. */
        const dragTo = async (where) => {
          const box = await (await page(ctx)).locator('#side-sash').boundingBox();
          const pageBox = await (await page(ctx)).locator('html').boundingBox();
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          const to = where === 'left' ? pageBox.x + 10 : pageBox.x + pageBox.width - 4;
          await ctx.page.mouse.move(x, y);
          await ctx.page.mouse.down();
          for (let i = 1; i <= 6; i++) {
            await ctx.page.mouse.move(x + ((to - x) * i) / 6, y);
            await new Promise((r) => setTimeout(r, 30));
          }
          await ctx.page.mouse.up();
        };
        const widthIs = (w, what) => waitFor(what, async () => near((await state()).width, w), 5_000);
        let s;
        try {
          await openTranscript(ctx);
          // A page about 1120 of its own pixels wide (70% in the test window): the panel can grow to about 520.
          await zoomTo(1120);
          if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
          await waitFor('the details panel to open', async () => (s = await state()).open && s.docked);
          await waitFor('the panel to finish sliding in', async () => near((s = await state()).sideLeft, s.bodyRight, 0.5));
          const max = maxFor(s.page);
          assert(max >= 490, `the page is wide enough to drag the panel to 490: ${JSON.stringify(s)}`);

          // The default: 300, with its handle inside its left edge, clear of the conversation's scrollbar.
          assert(near(s.width, 300, 0.5) && s.now === 300 && s.max === max, `the panel starts at 300, up to ${max}: ${JSON.stringify(s)}`);
          assert(s.sashShown && s.sashLeft >= s.bodyRight - 0.5 && near(s.sashLeft, s.sideLeft, 1), `the handle is inside the panel's left edge, not over the conversation's scrollbar: ${JSON.stringify(s)}`);
          const cutAt300 = s.cut;
          assert(cutAt300 > 0, `some changed files are cut short at 300: ${JSON.stringify(s)}`);

          // Dragged 180 to the left: 480. The conversation ends where the panel starts, and its rows have room.
          // Mid-conversation, the reader keeps their place.
          const reading = '.conversation .msg >> nth=10';
          await (await page(ctx)).locator(reading).evaluate((m) => {
            const b = document.body;
            b.scrollTop += (m.getBoundingClientRect().top - window.innerHeight / 3) / (Number(b.style.zoom) || 1);
          });
          await dragBy(180);
          await widthIs(480, 'a drag 180 to the left to widen the panel to 480');
          s = await state();
          assert(near(s.bodyRight, s.sideLeft, 1) && s.now === 480, `the conversation ends at the panel's new edge: ${JSON.stringify(s)}`);
          assert(s.cut < cutAt300, `fewer changed files are cut short at 480 (${s.cut}) than at 300 (${cutAt300})`);
          assert(await inView(ctx, '.conversation .msg', 10), 'the message being read is still in view after the drag');
          await waitFor('the width to be saved in transcriptDetailsWidth', async () => widthInSettings() === 480, 5_000);

          // As far left as the pointer goes: the most the tab has room for. As far right: 300.
          await dragTo('left');
          await widthIs(max, `a drag far to the left to stop at ${max}`);
          s = await state();
          assert(s.page - s.width >= 600 - 1 && s.width <= s.page / 2 + 1, `the conversation keeps 600 and the panel half the tab at most: ${JSON.stringify(s)}`);
          await dragTo('right');
          await widthIs(300, 'a drag far to the right to stop at 300');
          await waitFor('the default width to clear the setting', async () => widthInSettings() === undefined, 5_000);

          // The keys, on the focused handle: Left widens by 10, Shift+Right narrows by 50, End and Home go to the ends.
          // The conversation doesn't scroll meanwhile.
          await scrollPage(ctx, 0);
          const clicked = Date.now();
          await (await page(ctx)).click('.hero h1');
          await waitForKeyboard(ctx, () => page(ctx), 'the transcript to have the keyboard', clicked);
          await scrollPage(ctx, 600);
          const at = await scrolledBy(ctx);
          const key = async (k) => (await page(ctx)).press('#side-sash', k);
          for (let i = 0; i < 3; i++) await key('ArrowLeft');
          await widthIs(330, 'Left three times to widen the panel to 330');
          await key('End');
          await widthIs(max, `End to widen the panel to ${max}`);
          await key('Shift+ArrowRight');
          await widthIs(max - 50, `Shift+Right to narrow the panel by 50`);
          assert((await state()).now === max - 50, 'the handle says how wide the panel is');
          await waitFor('the keys to be saved in transcriptDetailsWidth', async () => widthInSettings() === max - 50, 5_000);
          await key('Home');
          await widthIs(300, 'Home to narrow the panel to 300');
          assert(Math.abs((await scrolledBy(ctx)) - at) < 2, 'the keys on the handle left the conversation where it was');

          // A double-click puts it back to 300.
          await dragBy(150);
          await widthIs(450, 'a drag to 450');
          await waitFor('450 to be saved', async () => widthInSettings() === 450, 5_000);
          await (await page(ctx)).dblclick('#side-sash');
          await widthIs(300, 'a double-click to reset the panel to 300');
          await waitFor('the reset to clear the setting', async () => widthInSettings() === undefined, 5_000);

          // Kept: a transcript opened again starts at the width chosen.
          await dragBy(150);
          await waitFor('450 to be saved again', async () => widthInSettings() === 450, 5_000);
          await resetWorkbench(ctx.page);
          await openTranscript(ctx);
          if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
          await widthIs(450, 'the transcript opened again to start at 450');

          // A narrower tab draws the panel narrower, a wider one gives it back, and under 900 it covers the conversation
          // at 300, with no handle.
          await zoomTo(1000);
          s = await state();
          assert(s.docked && near(s.width, maxFor(s.page)) && s.width < 450, `in a 1000 page the panel gives way to ${maxFor(s.page)}: ${JSON.stringify(s)}`);
          // Dragged at this zoom, the edge follows the pointer.
          await dragBy(-60);
          await widthIs(maxFor(s.page) - 60, 'at another zoom, a drag 60 to the right to narrow the panel by 60');
          await dragBy(30);
          await widthIs(maxFor(s.page) - 30, 'and 30 back to the left');
          const chosen = maxFor(s.page) - 30;
          // The drag's width is written to settings.json by VS Code from its own copy of the file: a zoom edited by
          // hand before that write lands is lost, and the tab stays at this zoom (SA-379).
          await waitFor(`${chosen} to be saved before the zoom changes`, async () => near(widthInSettings() ?? 0, chosen), 5_000);
          await zoomTo(1120);
          await widthIs(chosen, 'a wider tab to keep the width dragged in the narrower one');
          await dragBy(450 - chosen);
          await widthIs(450, 'a drag back to 450');
          await waitFor('450 to be saved once more', async () => widthInSettings() === 450, 5_000);
          await zoomTo(1000);
          await zoomTo(1120);
          await widthIs(450, 'the panel to grow back to 450 when the tab widens again');
          await zoomTo(820);
          await (await page(ctx)).click('#side-toggle');
          await waitFor('the panel to open over the conversation', async () => (s = await state()).open && !s.docked);
          assert(near(s.width, 300, 0.5) && !s.sashShown, `undocked, the panel is 300 with no handle: ${JSON.stringify(s)}`);
        } finally {
          await putZoomBack(ctx);
          if (widthInSettings() !== undefined) {
            const settings = JSON.parse(readFileSync(settingsFile(ctx), 'utf8'));
            delete settings['claudeSessions.transcriptDetailsWidth'];
            writeFileSync(settingsFile(ctx), JSON.stringify(settings, null, 2));
          }
        }
      },
    },
    {
      // Session details shows 8 rows of a list before Show more. The to-do in progress goes first under its own
      // sub-heading, so it shows even when it is the 10th of 12, and it holds still while the pointer is on the list
      // (SA-290).
      name: 'transcript-todo-in-progress-past-eight',
      prompt: TODOS_PROMPT,
      log: (info) => logOf(info, todosLog),
      async run(ctx) {
        await openTranscript(ctx);
        const log = logs.get(ctx.id);
        if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
        await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
        /** Where the to-do `text` is: its group, its place among the section's rows, whether it shows, and its state. */
        const where = async (text) =>
          (await page(ctx)).evaluate((text) => {
            const section = document.querySelector('#side-body details[data-section="todos"]');
            const row = [...(section?.querySelectorAll('.side-row.todo') ?? [])].find((r) => r.querySelector('.side-main')?.textContent === text);
            if (!row) return undefined;
            const li = row.closest('li');
            return {
              group: row.closest('.side-group')?.querySelector('.side-group-head')?.textContent || '',
              index: [...section.querySelectorAll('.side-list > li')].indexOf(li),
              shown: !li.hidden && row.getBoundingClientRect().height > 0,
              status: ['done', 'active', 'pending'].find((s) => row.classList.contains(s)),
              heads: [...section.querySelectorAll('.side-group-head')].map((h) => h.textContent),
              groupNames: [...section.querySelectorAll('[role="group"]')].map((g) => document.getElementById(g.getAttribute('aria-labelledby'))?.textContent || ''),
              more: section.querySelector('[data-more]')?.textContent || '',
              count: section.querySelector('.side-count')?.textContent || '',
            };
          }, text);
        let w;
        const until = (what, check, timeout = 15_000) =>
          waitFor(what, async () => {
            w = await check();
            return !!w;
          }, timeout).catch((e) => {
            throw new Error(`${e.message}: ${JSON.stringify(w)}`);
          });
        // Step 10 is in progress: first, under In progress, shown; Others holds the other eleven, 7 of them shown.
        await until('step 10 to show first under In progress', async () => {
          const r = await where('Step 10');
          return r?.status === 'active' && r.group === 'In progress1' && r.index === 0 && r.shown ? r : undefined;
        });
        assert(w.count === '12', `the section's count reads ${w.count}`);
        assert(JSON.stringify(w.heads) === '["In progress1","Others11"]' && JSON.stringify(w.groupNames) === JSON.stringify(w.heads),`the groups: ${JSON.stringify(w)}`);
        assert(w.more === 'Show 4 more', `Show more reads "${w.more}"`);
        // Step 10 is done and step 11 starts while the pointer is on step 10: it keeps its place, and step 11 stays
        // where it was, behind Show more.
        await (await page(ctx)).hover('#side-body details[data-section="todos"] .side-row.todo.active');
        const from = log.lines.length;
        const next = log.tool(20, 'TodoWrite', { todos: todoList(10) });
        log.result(21, next, 'Todos updated.');
        log.flush(ctx.s, from);
        await until('step 10 to stay put under the pointer once done', async () => {
          const r = await where('Step 10');
          return r?.status === 'done' && r.group === 'In progress1' && r.index === 0 && r.shown ? r : undefined;
        }, 20_000);
        const held = await where('Step 11');
        assert(held.status === 'active' && held.group === 'Others11' && !held.shown, `step 11 while held: ${JSON.stringify(held)}`);
        // The pointer leaves: step 11 goes first, and step 10 back to its place, behind Show more.
        await (await page(ctx)).hover('.hero h1');
        await until('step 11 to go first once the pointer has left', async () => {
          const r = await where('Step 11');
          return r?.group === 'In progress1' && r.index === 0 && r.shown ? r : undefined;
        }, 10_000);
        const back = await where('Step 10');
        assert(back.group === 'Others11' && back.index === 10 && !back.shown && back.more === 'Show 4 more', `step 10 once released: ${JSON.stringify(back)}`);
      },
    },
    {
      // Compare with before the session on a .md file while *.md opens in the markdown preview (SA-172): the diff is
      // VS Code's text diff editor, not two previews. Opening the file itself then shows the preview, so the
      // association did hold in the window.
      name: 'transcript-compare-markdown',
      prompt: COMPARE_PROMPT,
      log: (info) => logOf(info, compareLog),
      async run(ctx) {
        const file = compareFile(ctx.s.work);
        makeCompareRepo(file);
        const openSide = async () => {
          if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
          await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
        };
        await withEditorAssociations(ctx, MARKDOWN_PREVIEW, async () => {
          await openTranscript(ctx);
          await openSide();
          const row = 'details[data-section="changed"] li.has-actions';
          assert(/notes\.md/.test((await text(ctx, row))[0] ?? ''), `the changed file should be notes.md: ${JSON.stringify(await text(ctx, row))}`);
          // The row's actions show while it is hovered.
          await (await page(ctx)).hover(row);
          await (await page(ctx)).click(`${row} button[data-cmd="compareFile"]`);
          const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: 'notes.md (at ' });
          await waitFor('the compare tab to open', async () => (await diffTab.count()) === 1, 10_000);
          assert(/before the session\) ↔ now/.test((await diffTab.textContent()) ?? ''), `the compare tab is titled "${await diffTab.textContent()}"`);
          await waitFor('a text diff editor with the file now on its right', () => textDiffShows(ctx.page, 'hello world'), 10_000);
          const original = await textDiffOriginal(ctx.page);
          assert(original.includes('helo world'), `the diff's left side should hold the file before the session: ${JSON.stringify(original)}`);
          assert(!(await markdownPreviewOpen(ctx.page)), 'a markdown preview opened for the compare');
          // The file itself, from the same row, does open in the preview: the association holds in this window. The
          // compare took the transcript's place in its group, so the transcript's tab comes back to the front first.
          await tab(ctx).click();
          await openSide();
          await (await page(ctx)).click(`${row} .side-row`);
          await waitFor('notes.md to open in the markdown preview', () => markdownPreviewOpen(ctx.page), 10_000);
        });
      },
    },
    {
      // Show this session's edits (SA-169) on a file the session edited twice, which is not on disk and in no
      // repository: a text diff of the file before the first edit against the file after the second. The second edit's
      // log has no file before, so the right side is that edit applied to what the first left.
      name: 'transcript-session-edits-diff',
      prompt: SESSION_EDITS_PROMPT,
      log: (info) => logOf(info, (log) => editDiffLog(info.cwd, log, SESSION_EDITS_PROMPT)),
      async run(ctx) {
        await openTranscript(ctx);
        await showSessionEdits(ctx, 'app.ts');
        const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: 'app.ts (before the session) ↔ after its 2 changes' });
        await waitFor('the whole-change diff tab to open', async () => (await diffTab.count()) === 1, 10_000);
        await waitFor('a text diff editor with the file after both edits on its right', () => textDiffShows(ctx.page, 'export const name = "server";'), 10_000);
        await textDiffShows(ctx.page, 'const port = 8080;');
        const before = await textDiffOriginal(ctx.page);
        assert(before.includes('export const name = "app";') && before.includes('const port = 3000;') && before.includes('// a line far from the change'), `the left side should be the whole file before the session: ${JSON.stringify(before)}`);
      },
    },
    {
      // The same on a file the session created and then overwrote, NOTES.md, while *.md opens in the markdown preview:
      // an empty left side, the file as the session left it on the right, and a text diff all the same (SA-172).
      name: 'transcript-session-edits-new-file',
      prompt: SESSION_EDITS_NEW_PROMPT,
      log: (info) => logOf(info, (log) => writeLog(info.cwd, log, SESSION_EDITS_NEW_PROMPT)),
      async run(ctx) {
        await withEditorAssociations(ctx, MARKDOWN_PREVIEW, async () => {
          await openTranscript(ctx);
          await showSessionEdits(ctx, 'NOTES.md');
          const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: 'NOTES.md (new in the session) ↔ after its 2 changes' });
          await waitFor('the whole-change diff tab to open', async () => (await diffTab.count()) === 1, 10_000);
          await waitFor('a text diff editor with the file as the session left it on its right', () => textDiffShows(ctx.page, '- A /health check'), 10_000);
          await textDiffShows(ctx.page, '# Release notes');
          const before = await textDiffOriginal(ctx.page);
          assert(!before.trim(), `the left side should be empty for a file the session created: ${JSON.stringify(before)}`);
          assert(!(await markdownPreviewOpen(ctx.page)), 'a markdown preview opened for the diff');
        });
      },
    },
    {
      // A file whose log has no file before the session's edit (a file of 10,000 characters or more): Show this
      // session's edits opens the edits as a diff-text document, which says why, and no diff editor. The document is
      // read-only, not untitled: no unsaved dot, and closing its tab asks nothing (SA-197).
      name: 'transcript-session-edits-fallback',
      prompt: SESSION_EDITS_FALLBACK_PROMPT,
      log: (info) => logOf(info, (log) => patchLog(info.cwd, log, SESSION_EDITS_FALLBACK_PROMPT)),
      async run(ctx) {
        await openTranscript(ctx);
        await showSessionEdits(ctx, 'server.ts');
        await waitFor('the edits as a document that says why', async () => (await editorText(ctx.page)).includes('This log does not record the file before the edits'), 10_000);
        const shown = await editorText(ctx.page);
        assert(shown.includes('-  const port = 3000;') && shown.includes('+  const port = Number(process.env.PORT ?? 3000);'), `the document should list the edit's replaced and replacement text: ${JSON.stringify(shown.slice(0, 400))}`);
        assert(!(await ctx.page.locator('.monaco-diff-editor').count()), 'a diff editor opened with no file before to show');
        const editsTab = ctx.page.locator('.tabs-container .tab', { hasText: "server.ts (this session's edits).diff" });
        await waitFor('the edits tab to show', async () => (await editsTab.count()) === 1, 5_000);
        assert(!/\bdirty\b/.test((await editsTab.getAttribute('class')) ?? ''), 'the edits tab is marked unsaved');
        // Its ".diff" name gives it the diff language, as the untitled document had.
        const mode = ctx.page.locator('[id="status.editor.mode"]');
        await waitFor('the status bar to name the diff language', async () => ((await mode.textContent().catch(() => '')) ?? '').trim() === 'Diff', 5_000);
        await editsTab.hover();
        await editsTab.locator('.tab-actions .action-label').first().click();
        await waitFor('the edits tab to close', async () => (await editsTab.count()) === 0, 5_000);
        assert((await ctx.page.locator('.monaco-dialog-box').count()) === 0, 'a dialog opened as the edits tab closed');
      },
    },
    {
      // Review all changes in the Files changed heading (SA-171), while *.md opens in the markdown preview: a
      // multi-file changes editor titled by the session, with each file's whole change in the session as an entry,
      // the .md one a text diff, and a message naming the file whose log has no file before the session.
      name: 'transcript-review-all-changes',
      prompt: REVIEW_ALL_PROMPT,
      log: (info) => logOf(info, (log) => reviewAllLog(info.cwd, log)),
      async run(ctx) {
        const toasts = ctx.page.locator('.notifications-toasts .notification-toast', { hasText: 'could not be shown' });
        await withEditorAssociations(ctx, MARKDOWN_PREVIEW, async () => {
          await openTranscript(ctx);
          if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
          await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
          const section = 'details[data-section="changed"]';
          assert((await text(ctx, `${section} summary .side-count`))[0] === '3', 'three files changed');
          await (await page(ctx)).click(`${section} summary button[data-cmd="reviewChanges"]`);
          // VS Code adds the file count to the title: "Changes in <session> (2 files)".
          const changesTab = ctx.page.locator('.tabs-container .tab', { hasText: 'Changes in ' });
          await waitFor('the changes editor titled by the session to open', async () => (await changesTab.count()) === 1, 10_000);
          assert(((await changesTab.textContent()) ?? '').includes(`Changes in ${ctx.title}`), `the changes tab is titled "${await changesTab.textContent()}"`);
          let entries = [];
          await waitFor('the changes editor to list the two files it can show, with their text', async () => {
            entries = await changesEntries(ctx.page);
            return entries.length === 2 && entries.every((e) => e.right.trim() && e.left.trim());
          }, 10_000).catch((err) => {
            throw new Error(`${err.message}; the entries: ${JSON.stringify(entries)}`);
          });
          const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
          assert(JSON.stringify(Object.keys(byName).sort()) === JSON.stringify(['app.ts', 'guide.md']), `the entries: ${JSON.stringify(entries)}`);
          const { 'app.ts': app, 'guide.md': guide } = byName;
          // app.ts: the whole file before the first edit against after both, the second applied to what the first left.
          assert(app.left.includes('export const name = "app";') && app.left.includes('const port = 3000;') && app.left.includes('// a line far from the change'), `app.ts's left side is the file before the session: ${JSON.stringify(app)}`);
          assert(app.right.includes('export const name = "server";') && app.right.includes('const port = 8080;'), `app.ts's right side is the file after both edits: ${JSON.stringify(app)}`);
          assert(guide.left.includes('helo world') && guide.right.includes('hello world'), `guide.md is a text diff, the typo on the left and the fix on the right: ${JSON.stringify(guide)}`);
          // The file it cannot show is named, not dropped.
          await waitFor('the message naming the file left out', async () => (await toasts.count()) === 1, 10_000);
          const said = ((await toasts.first().textContent()) ?? '').replace(/\s+/g, ' ');
          assert(/1 file could not be shown: gone\/server\.ts\./.test(said), `the message says "${said}"`);
          // A preview would open a moment after the entries draw, so watch for one for a while rather than look once.
          for (const end = Date.now() + 2_000; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
            assert(!(await markdownPreviewOpen(ctx.page)), 'a markdown preview opened for the review');
          }
          // The heading's button did not fold the section it is in. The changes tab's title has the session's too.
          await ctx.page.locator('.tabs-container .tab', { hasText: ctx.title }).filter({ hasNotText: 'Changes in ' }).first().click();
          assert(await (await page(ctx)).$eval(section, (d) => d.open), 'Review all changes folded the Files changed section');
        });
        // The message goes with the scenario.
        await toasts.first().hover().catch(() => undefined);
        await toasts.first().locator('.codicon-notifications-clear').click().catch(() => undefined);
      },
    },
    {
      // A commit in Session details opens in VS Code's multi-file changes editor (SA-170), one entry per file, while
      // *.md opens in the markdown preview: the .md entry is a text diff all the same. The row's action shows the
      // commit's message and stat.
      name: 'transcript-commit-changes',
      prompt: COMMIT_PROMPT,
      log: (info) => {
        const made = makeCommitRepo(info.cwd);
        commitRepos.set(info.id, made);
        return logOf({ ...info, cwd: made.repo }, commitLog);
      },
      async run(ctx) {
        const { hash } = commitRepos.get(ctx.id);
        const title = `${hash.slice(0, 7)} ${COMMIT_SUBJECT}`;
        const openSide = async () => {
          if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
          await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
        };
        const row = 'details[data-section="commits"] li.has-actions';
        const openChanges = async () => {
          await openTranscript(ctx);
          await openSide();
          const subjects = await text(ctx, `${row} .side-main`);
          assert(subjects[0] === COMMIT_SUBJECT, `the commit row should be "${COMMIT_SUBJECT}": ${JSON.stringify(subjects)}`);
          await (await page(ctx)).click(`${row} button[data-cmd="showCommit"]`);
          // VS Code adds the file count to the title: "<hash> <subject> (4 files)".
          const changesTab = ctx.page.locator('.tabs-container .tab', { hasText: title });
          await waitFor(`the changes editor titled "${title}" to open`, async () => (await changesTab.count()) === 1, 10_000);
          let entries = [];
          await waitFor('the changes editor to list the four files with their text', async () => {
            entries = await changesEntries(ctx.page);
            return entries.length === 4 && entries.every((e) => e.right.trim() || e.left.trim());
          }, 10_000).catch((err) => {
            throw new Error(`${err.message}; the entries: ${JSON.stringify(entries)}`);
          });
          const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
          assert(JSON.stringify(Object.keys(byName).sort()) === JSON.stringify(['added.txt', 'app.txt', 'gone.txt', 'notes.md']), `the entries: ${JSON.stringify(entries)}`);
          const { 'app.txt': app, 'added.txt': added, 'gone.txt': gone, 'notes.md': notes } = byName;
          assert(app.left.includes('start') && !app.left.includes('finish') && app.right.includes('finish'), `app.txt is the parent's against the commit's: ${JSON.stringify(app)}`);
          assert(!added.left.trim() && added.right.includes('a new file'), `added.txt has an empty left side: ${JSON.stringify(added)}`);
          assert(gone.left.includes('old file') && !gone.right.trim(), `gone.txt has an empty right side: ${JSON.stringify(gone)}`);
          assert(notes.left.includes('helo world') && notes.right.includes('hello world'), `notes.md is a text diff, the typo on the left and the fix on the right: ${JSON.stringify(notes)}`);
          // A preview would open a moment after the entries draw, so watch for one for a while rather than look once.
          for (const end = Date.now() + 2_000; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
            assert(!(await markdownPreviewOpen(ctx.page)), 'a markdown preview opened for the commit');
          }
        };
        const openMessage = async () => {
          // The changes editor took the transcript's place in its group, so the transcript comes back to the front.
          await tab(ctx).click();
          await openSide();
          await (await page(ctx)).hover(row);
          await (await page(ctx)).click(`${row} button[data-cmd="showCommitMessage"]`);
          const shown = () => ctx.page.evaluate(() => [...document.querySelectorAll('.editor-instance .monaco-editor .view-lines')].map((v) => (v.textContent || '').replace(/ /g, ' ')).join('\n'));
          await waitFor('the commit message and stat to open', async () => {
            const t = await shown();
            return t.includes(COMMIT_SUBJECT) && t.includes('4 files changed');
          }, 10_000);
          // It is a read-only document, not an untitled one: no unsaved dot, and closing its tab asks nothing (SA-190).
          const messageTab = ctx.page.locator('.tabs-container .tab', { hasText: `commit ${hash.slice(0, 7)}` });
          await waitFor('the message tab to show', async () => (await messageTab.count()) === 1, 5_000);
          assert(!/\bdirty\b/.test((await messageTab.getAttribute('class')) ?? ''), 'the message tab is marked unsaved');
          await messageTab.hover();
          await messageTab.locator('.tab-actions .action-label').first().click();
          await waitFor('the message tab to close', async () => (await messageTab.count()) === 0, 5_000);
          assert((await ctx.page.locator('.monaco-dialog-box').count()) === 0, 'a dialog opened as the message tab closed');
        };
        // The session ran in its repository, so the sidebar lists it in a project group of its own, which starts
        // closed. Open it to reach the card, and close it again at the end.
        const item = ctx.page.locator('.activitybar .action-item', { has: ctx.page.locator('[aria-label^="SessionsAI"]') }).first();
        if (!/\bchecked\b/.test((await item.getAttribute('class')) ?? '')) await item.click();
        const side = await frameWith(ctx.page, '#list.list', 'the sidebar');
        const group = side.locator('.group').filter({ has: side.locator('.group-label', { hasText: /^e2e-commit-repo$/ }) });
        const closed = async () => /\bcollapsed\b/.test((await group.getAttribute('class')) ?? '');
        await group.waitFor({ timeout: 10_000 });
        const wasClosed = await closed();
        if (wasClosed) {
          await group.locator('.group-header').click();
          await waitFor('the e2e-commit-repo group to open', async () => !(await closed()));
        }
        try {
          await withEditorAssociations(ctx, MARKDOWN_PREVIEW, openChanges);
          await openMessage();
        } finally {
          if (wasClosed && !(await closed().catch(() => true))) await group.locator('.group-header').click().catch(() => undefined);
        }
      },
    },
    {
      // SA-774: every pull request the log records, not only those the main thread's own output shows.
      name: 'transcript-pull-requests',
      prompt: PRS_PROMPT,
      log: (info) => logOf(info, pullRequestsLog),
      async run(ctx) {
        await openTranscript(ctx);
        if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
        await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
        const rows = await text(ctx, 'details[data-section="prs"] .side-row');
        assert(JSON.stringify(rows) === JSON.stringify(['example/demo#21', 'example/demo#22', 'example/demo#23']), `the pull requests: ${JSON.stringify(rows)}`);
      },
    },
    {
      name: 'transcript-prompt-cost',
      prompt: COST_PROMPT,
      log: (info) => logOf(info, costLog),
      async run(ctx) {
        await openTranscript(ctx);
        // 1000 input and 5000 output tokens at $4 and $20 per million: $0.10, in 2 minutes. Then $0.40 in 45 seconds.
        await waitFor('the cost beside each prompt', async () => (await count(ctx, '.msg.user .turn-chip')) === 2);
        assert(JSON.stringify(await text(ctx, '.msg.user .turn-chip')) === JSON.stringify(['$0.10 · 2m', '$0.40 · 45s']), `the prompts' chips: ${JSON.stringify(await text(ctx, '.msg.user .turn-chip'))}`);
        // The details panel has the same figures, beside each prompt.
        if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
        await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
        const side = await text(ctx, '.side-row.prompt .side-cost');
        assert(JSON.stringify(side) === JSON.stringify(['$0.10 · 2m', '$0.40 · 45s']), `the details panel's costs: ${JSON.stringify(side)}`);
      },
    },
    {
      name: 'transcript-live-update',
      prompt: LIVE_PROMPT,
      log: (info) => logOf(info, liveLog),
      async run(ctx) {
        await openTranscript(ctx);
        const log = logs.get(ctx.id);
        await waitFor('the page to open at its bottom', async () => (await fromBottom(ctx)) <= 80);
        // Read from the top, with something on the page that a rebuild would lose.
        await (await page(ctx)).evaluate(() => {
          document.body.scrollTop = 0;
          window.__e2eKept = true;
        });
        await waitFor('the page to scroll to its top', async () => (await scrolledBy(ctx)) < 5);
        // The log grows while the reader is up there.
        const from = log.lines.length;
        log.user(100, 'A follow-up question.');
        log.text(105, 'The follow-up answer arrives.');
        log.flush(ctx.s, from);
        await waitFor('the new messages to appear in the open tab', async () => (await text(ctx, '.conversation')).join(' ').includes('The follow-up answer arrives.'), 20_000);
        const frame = await page(ctx);
        assert(await frame.evaluate(() => window.__e2eKept === true), 'the tab was updated in place, not rebuilt');
        assert((await frame.evaluate(() => document.body.scrollTop)) < 5, 'the reader stays where they were');
        await waitFor('the new-messages dot', async () => (await page(ctx)).$eval('#jump', (b) => b.classList.contains('has-new') && b.classList.contains('visible')));
        assert((await (await page(ctx)).$eval('#jump', (b) => b.dataset.tip)) === 'New messages below', 'the jump button says there are new messages');
        // Going to the latest message clears it.
        await (await page(ctx)).click('#jump');
        await waitFor('the page to reach its bottom', async () => (await fromBottom(ctx)) <= 80);
        await waitFor('the dot to clear', async () => !(await (await page(ctx)).$eval('#jump', (b) => b.classList.contains('has-new'))));
        // At the bottom the page follows along.
        const more = log.lines.length;
        log.text(110, 'One more answer, read as it lands.');
        log.flush(ctx.s, more);
        await waitFor('the next message to appear', async () => (await text(ctx, '.conversation')).join(' ').includes('One more answer, read as it lands.'), 20_000);
        await waitFor('the page to follow the new message', async () => (await fromBottom(ctx)) <= 80);
        assert(!(await (await page(ctx)).$eval('#jump', (b) => b.classList.contains('has-new'))), 'no dot while following along');
        assert(await (await page(ctx)).evaluate(() => window.__e2eKept === true), 'still the same page');
      },
    },
    {
      name: 'transcript-end-kept-as-reply-grows',
      prompt: GROWING_PROMPT,
      log: (info) =>
        logOf(info, (log) => {
          zoomLog(GROWING_PROMPT)(log);
          runCall(log, 260);
          log.text(320, 'The checker is done.');
        }),
      files: runFiles,
      async run(ctx) {
        await openTranscript(ctx);
        const log = logs.get(ctx.id);
        let shown = () => page(ctx);
        const onPage = async (fn, arg) => (await shown()).evaluate(fn, arg);
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));
        const place = () =>
          onPage(() => {
            const b = document.body;
            return { top: Math.round(b.scrollTop), gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight), height: b.scrollHeight, msgs: document.querySelectorAll('.conversation .msg').length };
          });
        const scrollUp = async (by) => {
          await onPage((by) => (document.body.scrollTop = document.body.scrollHeight - document.body.clientHeight - by), by);
          await pause(200);
        };
        /** Runs `append`, waits until `words` are on the page, and gives where it was and is. */
        const grown = async (words, append) => {
          const before = await place();
          append();
          await waitFor(`"${words}" to appear`, () => onPage((words) => document.querySelector('.conversation').textContent.includes(words), words), 20_000);
          await pause(300);
          return { before, now: await place() };
        };
        /** The session's log with one more record, `add`ed to it, as Claude Code writes them during a turn. */
        const more = (words, add) =>
          grown(words, () => {
            const from = log.lines.length;
            add();
            log.flush(ctx.s, from);
          });
        const sameMessage = (r, what) => assert(r.now.msgs === r.before.msgs && r.now.height > r.before.height, `${what} did not grow the last message, so this proves nothing: ${JSON.stringify(r)}`);

        // At its end, the page stays there through one long record.
        await scrollUp(0);
        const long = await more('The long part ends here.', () => log.text(330, `${filler(12)}\n\nThe long part ends here.`));
        sameMessage(long, 'the long record');
        assert(long.now.height > long.before.height + 80, `the long record is not over 80 px, so this proves nothing: ${JSON.stringify(long)}`);
        assert(long.now.gap <= 2, `a long record left the page ${long.now.gap} px from its end: ${JSON.stringify(long)}`);

        // And through several short ones, a tool call among them, which together are more than the 80 px.
        await scrollUp(0);
        const start = await place();
        for (let i = 1; i <= 5; i++) {
          const words = `Short part ${i} of the reply.`;
          const r = await more(words, () => {
            if (i === 3) log.result(341, log.tool(340, 'Bash', { command: 'npm run list', description: 'List the parts' }), 'part 1');
            log.text(340 + i, words);
          });
          sameMessage(r, `short record ${i}`);
          assert(r.now.gap <= 2, `short record ${i} left the page ${r.now.gap} px from its end: ${JSON.stringify(r)}`);
        }
        const last = await place();
        assert(last.height > start.height + 80, `the short records are not over 80 px, so this proves nothing: ${JSON.stringify({ start, last })}`);

        // A new message after them is followed too.
        let openCall;
        const next = await more('An answer in a new message.', () => {
          openCall = log.tool(348, 'Bash', { command: 'npm run slow', description: 'Not answered yet' });
          log.user(350, 'One more question.');
          log.text(355, 'An answer in a new message.');
        });
        assert(next.now.msgs > next.before.msgs && next.now.gap <= 2, `a new message was not followed: ${JSON.stringify(next)}`);
        assert(!(await onPage(() => document.getElementById('jump').classList.contains('has-new'))), 'no new-messages dot while following along');

        // A header that gets taller is no growth of the conversation: a reader a little up from the end stays there.
        await scrollUp(40);
        const under = await place();
        await onPage(() => {
          const heroStats = `${document.getElementById('hero-stats').innerHTML}<p>One more row.</p>`;
          window.dispatchEvent(new MessageEvent('message', { data: { type: 'update', heroStats } }));
        });
        await pause(300);
        const taller = await place();
        assert(taller.height > under.height, `the header did not get taller, so this proves nothing: ${JSON.stringify({ under, taller })}`);
        assert(Math.abs(taller.gap - under.gap) <= 1, `a taller header moved a reader ${under.gap} px from the end: ${JSON.stringify({ under, taller })}`);

        // Scrolled up, the reader is not moved: well up the page, and just past what counts as its end, in the message that
        // grows.
        await more('The last message is tall now.', () => log.text(360, `${filler(20)}\n\nThe last message is tall now.`));
        const dot = () => onPage(() => document.getElementById('jump').classList.contains('has-new'));
        /** Goes to the end, which clears the dot, then `by` px up from it. */
        const readFrom = async (by) => {
          await scrollUp(0);
          await waitFor('the dot to clear at the end', async () => !(await dot()), 5_000);
          await scrollUp(by);
          assert(!(await dot()), 'scrolling up gave the new-messages dot');
        };
        for (const back of [1500, 150]) {
          await readFrom(back);
          const words = `Written with the reader ${back} px up.`;
          const r = await more(words, () => log.text(370, `${filler(5)}\n\n${words}`));
          sameMessage(r, 'the record');
          assert(r.now.top === r.before.top, `a growing reply moved a reader ${back} px from the end: ${JSON.stringify(r)}`);
          assert(await dot(), `no new-messages dot for a text added ${back} px below the reader`);
        }

        // A tool call added there gives the dot too. Its result filling in doesn't, nor does one in an earlier message,
        // though both rows are open and get taller.
        await readFrom(1500);
        let lastCall;
        const called = await more('List what is left', () => (lastCall = log.tool(380, 'Bash', { command: 'npm run left', description: 'List what is left' })));
        sameMessage(called, 'the tool call');
        assert(await dot(), 'no new-messages dot for a tool call added to the last message');
        await readFrom(1500);
        await onPage(() =>
          document.querySelectorAll('.conversation details.tool:has(.status.pending)').forEach((d) => {
            d.open = true;
            d.dataset.touched = '';
          }),
        );
        for (const [what, call] of [['the last message', lastCall], ['an earlier message', openCall]]) {
          const words = `The result in ${what}.`;
          const r = await more(words, () => log.result(385, call, words));
          sameMessage(r, `a result in ${what}`);
          assert(!(await dot()), `a result in ${what} gave the new-messages dot`);
        }
        // Nor does a call the reader has hidden.
        await onPage(() => document.body.classList.add('hide-tools'));
        await readFrom(1500);
        await more('A call out of sight', () => log.tool(390, 'Bash', { command: 'npm run hidden', description: 'A call out of sight' }));
        assert(!(await dot()), 'a tool call gave the new-messages dot while tool calls are hidden');
        await onPage(() => document.body.classList.remove('hide-tools'));

        // A reply whose thinking is logged first, and not shown, has an empty block until its first text or tool call,
        // which gives the dot. The thinking alone doesn't.
        const blocks = () => onPage(() => [...document.querySelectorAll('.conversation > .block')].map((b) => b.childElementCount));
        for (const [what, words, first] of [
          ['text', 'The whole answer.', () => log.text(410, 'The whole answer.')],
          ['tool call', 'Look before answering', () => log.tool(410, 'Bash', { command: 'npm run look', description: 'Look before answering' })],
        ]) {
          await more(`Think first, then a ${what}.`, () => log.user(400, `Think first, then a ${what}.`));
          await readFrom(1500);
          const was = await blocks();
          const from = log.lines.length;
          log.assistant(405, [{ type: 'thinking', thinking: 'A thought that is not shown.', signature: '' }]);
          log.flush(ctx.s, from);
          await waitFor('the block of the hidden thinking', async () => (await blocks()).length > was.length, 20_000);
          await pause(300);
          const thought = await blocks();
          assert(thought.length === was.length + 1 && thought.at(-1) === 0, `the thinking did not make one empty block, so this proves nothing: ${JSON.stringify({ was, thought })}`);
          assert(!(await dot()), 'hidden thinking gave the new-messages dot');
          await more(words, first);
          assert((await blocks()).length === thought.length, `the ${what} did not go in the block of its thinking, so this proves nothing`);
          assert(await dot(), `no new-messages dot for a reply's first ${what} after its hidden thinking`);
        }

        // A list drawn with other line breaks, as a blank line and a second item do, is still more of the same text. Claude
        // Code's log never makes a text longer (VS Code Chat's does), so the page is sent the drawings itself.
        const lastText = (md) =>
          onPage((md) => {
            const index = Number([...document.querySelectorAll('.conversation > .block')].at(-1).dataset.block);
            const html = `<div class="msg assistant"><div class="msg-main"><div class="md">${md}</div></div></div>`;
            window.dispatchEvent(new MessageEvent('message', { data: { type: 'update', patch: { blocks: [{ index, html }], length: index + 1 } } }));
          }, md);
        await lastText('<ul>\n<li>One</li>\n</ul>\n');
        await readFrom(1500);
        await lastText('<ul>\n<li>\n<p>One</p>\n</li>\n<li>\n<p>Two</p>\n</li>\n</ul>\n');
        assert(await dot(), 'no new-messages dot for a second item after a blank line in a list');

        // A subagent run's tab, where the whole run is one reply, does the same.
        await (await page(ctx)).click(`.conversation .subagent-open[data-arg="${AGENT}"]`);
        shown = () => frameWith(ctx.page, 'body.subagent-run', 'the subagent run');
        const runLog = path.join(path.dirname(logPath(ctx.s, ctx.id)), ctx.id, 'subagents', `agent-${AGENT}.jsonl`);
        let n = 2;
        const runMore = (words) =>
          grown(words, () => {
            n++;
            appendFileSync(runLog, JSON.stringify({
              isSidechain: true,
              agentId: AGENT,
              sessionId: ctx.id,
              cwd: log.cwd,
              uuid: `${AGENT}-${n}`,
              timestamp: new Date(Date.now() - 29 * 3600 * 1000 + n * 1000).toISOString(),
              type: 'assistant',
              message: { id: `msg_e2e_run${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: `${filler(20)}\n\n${words}` }], usage: { input_tokens: 500, output_tokens: 40 } },
            }) + '\n');
          });
        await waitFor("the run's reply", () => onPage(() => document.querySelector('.conversation').textContent.includes('Checked every item')));
        await scrollUp(0);
        const run = await runMore('The run goes on.');
        sameMessage(run, "the run's record");
        assert(run.now.gap <= 2, `the run's tab was left ${run.now.gap} px from its end: ${JSON.stringify(run)}`);
        await scrollUp(150);
        const runUp = await runMore('The run goes on again.');
        sameMessage(runUp, "the run's next record");
        assert(runUp.now.top === runUp.before.top, `the growing run moved a reader 150 px from its end: ${JSON.stringify(runUp)}`);
        assert(await dot(), "no new-messages dot in the run's tab");
      },
    },
    {
      name: 'transcript-end-kept-on-resize',
      prompt: SHORTER_PROMPT,
      log: (info) =>
        logOf(info, (log) => {
          zoomLog(SHORTER_PROMPT)(log);
          runCall(log, 260);
          const list = log.tool(300, 'Bash', { command: 'npm run list', description: 'List the parts' });
          log.result(305, list, Array.from({ length: 60 }, (_, i) => `part ${i + 1}`).join('\n'));
          log.text(320, 'The checker is done.');
        }),
      files: runFiles,
      async run(ctx) {
        const was = await windowSize(ctx);
        let shown = () => page(ctx);
        const onPage = async (fn, arg) => (await shown()).evaluate(fn, arg);
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));
        /** Scrolls up from the end by `by` px, or to the end with 0. */
        const scrollUp = async (by) => {
          await onPage((by) => (document.body.scrollTop = document.body.scrollHeight - document.body.clientHeight - by), by);
          await pause(200);
        };
        /** The page's size and place, and the message at the top of the reading area. */
        const place = () =>
          onPage(() => {
            const b = document.body;
            const bar = document.querySelector('.topbar').getBoundingClientRect().bottom;
            const msgs = [...document.querySelectorAll('.conversation .msg')];
            return { w: window.innerWidth, h: window.innerHeight, top: Math.round(b.scrollTop), gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight), msg: msgs.findIndex((m) => m.getBoundingClientRect().bottom > bar + 4) };
          });
        /** Runs `act`, waits until the page has the size `sized(before, now)` asks for, and gives where it was and is. */
        const resized = async (what, act, sized) => {
          const before = await place();
          await act();
          let now;
          await waitFor(`the tab to change size: ${what}`, async () => sized(before, (now = await place())), 10_000).catch((err) => {
            throw new Error(`${err.message}: ${JSON.stringify({ before, now })}`);
          });
          await pause(500);
          return { before, now: await place() };
        };
        // By more than the 80 px that still count as being at the end, or it proves nothing.
        const shorter = (a, b) => b.h < a.h - 100;
        const taller = (a, b) => b.h > a.h + 100;
        const steps = [
          ['a shorter window', () => setWindowWidth(ctx, 1200, 480), shorter],
          ['a taller window', () => setWindowWidth(ctx, 1200, 800), taller],
          ['a narrower window', () => setWindowWidth(ctx, 900, 800), (a, b) => b.w < a.w - 100],
          ['a wider window', () => setWindowWidth(ctx, 1200, 800), (a, b) => b.w > a.w + 100],
          // VS Code's bottom panel, on a view that starts no shell.
          ['the bottom panel opened', () => runCommand(ctx, 'Focus on Problems View'), shorter],
          ['the bottom panel closed', () => runCommand(ctx, 'View: Hide Panel'), taller],
        ];
        try {
          await openTranscript(ctx);
          await setWindowWidth(ctx, 1200, 800);
          await waitFor('the window to be 1200 by 800', async () => {
            const { w, h } = await windowSize(ctx);
            return Math.abs(w - 1200) <= 2 && Math.abs(h - 800) <= 2;
          });
          await pause(500);

          // At its end, the page stays there through all of it.
          await scrollPage(ctx, 'end');
          await pause(200);
          for (const [what, act, sized] of steps) {
            const r = await resized(what, act, sized);
            assert(r.now.gap <= 2, `at its end, ${what} left the page ${r.now.gap} px from it: ${JSON.stringify(r)}`);
          }
          // Shorter, it still follows a message that arrives.
          await resized('a shorter window again', () => setWindowWidth(ctx, 1200, 480), shorter);
          const log = logs.get(ctx.id);
          const from = log.lines.length;
          log.user(390, 'One more question.');
          log.text(400, 'An answer that lands in the shorter tab.');
          log.flush(ctx.s, from);
          await waitFor('the new message to appear', async () => (await text(ctx, '.conversation')).join(' ').includes('An answer that lands in the shorter tab.'), 20_000);
          let end;
          await waitFor('the page to follow the new message', async () => (end = await place()).gap <= 2, 3_000).catch((err) => {
            throw new Error(`${err.message}: ${JSON.stringify(end)}`);
          });
          await resized('the window as it was', () => setWindowWidth(ctx, 1200, 800), taller);

          // Scrolled up, the reader is not moved: well up the page, and just past what counts as its end.
          for (const back of [1500, 150]) {
            // The other widths are for the reader well up the page: this close to the end, nothing is checked for them.
            for (const [what, act, sized] of back === 150 ? steps.filter(([, , sized]) => sized === shorter || sized === taller) : steps) {
              // A taller tab has nothing left below the reader who is this close to the end, so there it ends at its end.
              if (back === 150 && sized !== shorter) {
                await resized(what, act, sized);
                continue;
              }
              await scrollUp(back);
              const r = await resized(what, act, sized);
              // Another width wraps the text anew, so there only the message being read can be the same.
              const kept = r.now.w === r.before.w ? r.now.top === r.before.top : r.now.msg === r.before.msg && r.now.gap > 80;
              assert(kept, `${what} moved a reader ${back} px from the end: ${JSON.stringify(r)}`);
            }
          }

          // Scrolled up in a short tab, then the tab taller and short again with no scroll between: the taller tab brings the
          // reader near the end, or to it, which must not count as going there.
          const upStays = async (what, short, tall) => {
            for (const back of [340, 150]) {
              await scrollUp(back);
              const up = await resized(`${what}, taller`, tall, taller);
              assert(up.now.gap <= 80, `the taller tab did not bring the reader near the end, so this proves nothing: ${JSON.stringify(up)}`);
              const r = await resized(`${what}, short again`, short, shorter);
              assert(r.now.top === r.before.top && r.now.gap > 80, `${what}: a taller tab and a short one again moved a reader ${back} px from the end: ${JSON.stringify({ up, r })}`);
            }
          };
          const windowShort = () => setWindowWidth(ctx, 1200, 480);
          const windowTall = () => setWindowWidth(ctx, 1200, 800);
          await resized('a short window', windowShort, shorter);
          await upStays('the window', windowShort, windowTall);
          // Their own scroll to the end does count, again.
          await scrollUp(0);
          await resized('a taller window, at the end', windowTall, taller);
          const again = await resized('a shorter window, back at the end', windowShort, shorter);
          assert(again.now.gap <= 2, `a reader back at the end was not kept there: ${JSON.stringify(again)}`);
          await resized('the window as it was', windowTall, taller);
          const panelShown = () => runCommand(ctx, 'Focus on Problems View');
          const panelHidden = () => runCommand(ctx, 'View: Hide Panel');
          await resized('the bottom panel opened', panelShown, shorter);
          await upStays('the bottom panel', panelShown, panelHidden);
          await resized('the bottom panel closed', panelHidden, taller);

          // What a reader at the end opens there takes them off it: a shorter tab leaves them on what they opened.
          // The taller tab has them at the very end already, where a scroll to it is none: up first.
          await scrollUp(340);
          await scrollPage(ctx, 'end');
          await pause(200);
          await onPage(() => {
            const more = document.createElement('div');
            more.style.height = '400px';
            more.id = 'e2e-more';
            document.querySelector('.conversation').append(more);
          });
          await pause(200);
          const opened = await resized('a shorter window, with more opened at the end', () => setWindowWidth(ctx, 1200, 480), shorter);
          assert(opened.before.gap > 300, `the page is still at its end with more opened there, so this proves nothing: ${JSON.stringify(opened)}`);
          assert(opened.now.top === opened.before.top, `a shorter window moved a reader who had opened something at the end: ${JSON.stringify(opened)}`);
          // Closed again, with no scroll, they are back at the end.
          await resized('the window as it was', windowTall, taller);
          await onPage(() => document.getElementById('e2e-more').remove());
          await pause(200);
          const closed = await resized('a shorter window, with it closed again', windowShort, shorter);
          assert(closed.now.gap <= 2, `a reader who opened something at the end and closed it was not kept there: ${JSON.stringify(closed)}`);

          // So is one who opened a tool call there, scrolled down in it and closed it.
          await resized('the window as it was', windowTall, taller);
          await scrollUp(340);
          await scrollPage(ctx, 'end');
          await pause(200);
          const callAt = [await place()];
          const call = (await page(ctx)).locator('.conversation details.tool').last();
          await call.locator('summary').click();
          await pause(300);
          callAt.push(await place());
          await onPage(() => (document.body.scrollTop += 150));
          await pause(200);
          callAt.push(await place());
          const [callEnd, callOpen, callRead] = callAt;
          assert(callOpen.top === callEnd.top && callRead.top === callOpen.top + 150 && callRead.gap > 80, `the tool call was not opened at the end and scrolled down in, so this proves nothing: ${JSON.stringify(callAt)}`);
          await call.locator('summary').click();
          await pause(300);
          const callClosed = await resized('a shorter window, with the tool call closed', windowShort, shorter);
          assert(callClosed.before.gap <= 2, `closing the tool call did not leave the page at its end, so this proves nothing: ${JSON.stringify(callClosed)}`);
          assert(callClosed.now.gap <= 2, `a reader who opened a tool call at the end, scrolled down in it and closed it was not kept there: ${JSON.stringify(callClosed)}`);

          // A subagent run's tab does the same.
          await resized('the window as it was', windowTall, taller);
          await (await page(ctx)).click(`.conversation .subagent-open[data-arg="${AGENT}"]`);
          shown = () => frameWith(ctx.page, 'body.subagent-run', 'the subagent run');
          await onPage(() => {
            const more = document.createElement('div');
            more.style.height = '3000px';
            document.querySelector('.conversation').append(more);
          });
          await pause(200);
          await scrollUp(0);
          const run = await resized("a shorter window, on a run's tab", windowShort, shorter);
          assert(run.now.gap <= 2, `a run's tab at its end was not kept there: ${JSON.stringify(run)}`);
          await upStays("the window, on a run's tab", windowShort, windowTall);
        } finally {
          // Left open by a failure, the panel would shorten every later scenario's tab.
          if (await ctx.page.locator('.part.panel').isVisible()) await runCommand(ctx, 'View: Hide Panel');
          await setWindowWidth(ctx, was.w, was.h);
          if (was.maximized) await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize());
        }
      },
    },
    {
      name: 'transcript-other-branch',
      prompt: BRANCH_PROMPT,
      log: (info) => logOf(info, branchLog),
      async run(ctx) {
        await openTranscript(ctx);
        const log = logs.get(ctx.id);
        assert(!(await text(ctx, '.msg .pill')).some((t) => /other branch/.test(t)), 'no other-branch pill in a log with one line of conversation');
        await (await page(ctx)).evaluate(() => (window.__e2eKept = true));
        // A second Claude Code process answers the first question after the second one was asked: its record is
        // parented on the first answer, not on the second prompt.
        const firstAnswer = log.lines.map((l) => JSON.parse(l)).find((r) => r.type === 'assistant');
        const from = log.lines.length;
        log.text(60, 'A late answer from the other process.', { parent: firstAnswer.uuid });
        log.flush(ctx.s, from);
        await waitFor('the late answer to show', async () => (await text(ctx, '.conversation')).join(' ').includes('A late answer from the other process.'), 20_000);
        const pills = await text(ctx, '.msg.assistant .pill');
        assert(pills.some((t) => /other branch/.test(t)), `the late answer should carry the "other branch" pill: ${JSON.stringify(pills)}`);
        assert((await count(ctx, '.msg.assistant .pill')) === 1, 'only the late answer has the pill');
        // It sits under the question it answers, not at the end.
        const all = (await text(ctx, '.conversation')).join(' ');
        assert(all.indexOf('The first answer.') < all.indexOf('A late answer') && all.indexOf('A late answer') < all.indexOf('The second question.'), 'the late answer sits between the first answer and the second question');
        assert(await (await page(ctx)).evaluate(() => window.__e2eKept === true), 'the tab was updated in place');
      },
    },
    {
      name: 'transcript-unfinished-agents',
      prompt: UNFINISHED_PROMPT,
      log: (info) => logOf(info, unfinishedLog),
      // Cut off on its way to a tool call: its words are no reply (SA-899).
      files: (info) => runFiles(info, { stop_reason: 'tool_use' }, { finished: undefined, requestShape: 'background' }),
      async run(ctx) {
        await openTranscript(ctx);
        const line = () =>
          page(ctx).then((p) =>
            p.evaluate(() => {
              const d = document.querySelectorAll('.divider.unfinished');
              const box = d[0]?.getBoundingClientRect();
              const inner = [...(d[0]?.querySelectorAll('div, button, span') ?? [])].map((e) => e.getBoundingClientRect());
              return {
                count: d.length,
                text: (d[0]?.innerText || '').replace(/\s+/g, ' ').trim(),
                before: d[0]?.closest('.block').previousElementSibling?.textContent || '',
                after: d[0]?.closest('.block').nextElementSibling?.textContent || '',
                inside: inner.every((r) => r.left >= box.left - 1 && r.right <= box.right + 1),
              };
            }),
          );
        const shown = await line();
        assert(shown.count === 1 && shown.text === `3 background agents hadn't finished when Claude Code was started again ${UNFINISHED_NAMES.join(' · ')}`, `the line: ${JSON.stringify(shown)}`);
        assert(/All three are running/.test(shown.before) && /Where were we\?/.test(shown.after), `the line sits between the reply and the next prompt: ${JSON.stringify(shown)}`);
        assert(shown.inside, 'the names stay within the line');
        const card = () =>
          page(ctx).then((p) =>
            p.evaluate((d) => {
              const c = [...document.querySelectorAll('.conversation .msg.subagent')].find((m) => m.querySelector('.subagent-desc')?.textContent === d);
              return `${c?.querySelector('.pill.subagent-pill.cut-off')?.textContent.trim()}: ${c?.querySelector('.subagent-reply')?.textContent.trim()}`;
            }, UNFINISHED_NAMES[0]),
          );
        await waitFor("the agent's card to say that it did not finish", async () => (await card()) === "unfinished: Didn't finish, so there is no reply.", 15_000);
        // Its row in Session details says so too (SA-904), also in a narrow panel: there its name gives way, not the tag.
        const frame = await page(ctx);
        if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
        const row = (px) =>
          frame.evaluate(
            ({ id, px }) => {
              const side = document.getElementById('side');
              if (px) side.style.setProperty('--side', `${px}px`);
              else side.style.removeProperty('--side');
              const el = document.querySelector(`#side-body details[data-section="agents"] [data-agent="${id}"]`);
              const [main, tag, chip] = ['.side-main', '.side-tag.cut-off', '.subagent-model'].map((s) => el?.querySelector(s));
              const [m, t, c, r] = [main, tag, chip, el].map((e) => e?.getBoundingClientRect());
              const mid = (b) => b.top + b.height / 2;
              return {
                tag: tag?.textContent || '',
                width: r?.width ?? 0,
                whole: !!tag && t.width > 0 && tag.scrollWidth <= tag.clientWidth && (!chip || chip.scrollWidth <= chip.clientWidth),
                inOrder: !!t && !!m && !!c && m.width > 0 && m.right <= t.left && t.right <= c.left && c.right <= r.right,
                oneLine: !!t && !!m && !!c && Math.abs(mid(t) - mid(m)) <= 4 && Math.abs(mid(c) - mid(m)) <= 4,
                titleCut: !!main && main.scrollWidth > main.clientWidth,
              };
            },
            { id: AGENT, px },
          );
        for (const px of [0, 230]) {
          let r;
          await waitFor(`the agent's row to say that it did not finish, ${px ? 'in a narrow panel' : 'at the usual width'}`, async () => {
            r = await row(px);
            return r.tag === 'Unfinished' && r.whole && r.inOrder && r.oneLine && r.titleCut === !!px;
          }, 10_000).catch((e) => {
            throw new Error(`${e.message}: ${JSON.stringify(r)}`);
          });
        }
        await row(0);
        await frame.click('#side-toggle');
        const buttons = await text(ctx, '.unfinished-agent');
        assert(buttons.join() === UNFINISHED_NAMES[0], `only the run with a log opens: ${JSON.stringify(buttons)}`);
        await (await page(ctx)).click('.unfinished-agent');
        const run = await frameWith(ctx.page, 'body.subagent-run', 'the subagent run');
        assert(/Checked every item on the release list/.test(await run.innerText('.conversation')), "the run shows the subagent's own log");
      },
    },
    {
      name: 'transcript-rewound-turns',
      prompt: REWIND_PROMPT,
      log: (info) => logOf(info, rewoundLog),
      async run(ctx) {
        await openTranscript(ctx);
        const dividers = await text(ctx, '.divider.system');
        assert(dividers.includes('Rewound: 1 later prompt left out of the conversation'), `one line where the rewound turn was: ${JSON.stringify(dividers)}`);
        const all = (await text(ctx, '.conversation')).join(' ');
        assert(!all.includes('banana'), 'the rewound prompt and its reply are not shown');
        assert(all.indexOf('Noted: apple.') < all.indexOf('Rewound:') && all.indexOf('Rewound:') < all.indexOf('Which words did I ask you to remember?'), 'the line sits between the kept turn and the new prompt');
        assert(all.includes('Just apple.'), 'the reply on the live branch shows');
      },
    },
    {
      name: 'transcript-zoom-wheel',
      prompt: ZOOM_PROMPT,
      log: (info) => logOf(info, zoomLog(ZOOM_PROMPT)),
      async run(ctx) {
        try {
          await openTranscript(ctx);
          await waitFor('the page to open at its bottom', async () => (await fromBottom(ctx)) <= 80);
          assert((await zoomOf(ctx)) === 1, 'the transcript starts at 100%');
          const [send0, icon0] = await fixedSizes(ctx);
          const activityBar = async () => (await ctx.page.locator('.part.activitybar').boundingBox()).width;
          const bar0 = await activityBar();

          // At the bottom, a zoom keeps the reader at the bottom.
          await ctrlWheel(ctx, -100);
          await waitZoom(ctx, 1.1, 'Ctrl+wheel to zoom in to 110%');
          assert((await text(ctx, '.zoom-badge.visible'))[0] === '110%', 'the badge shows 110% while zooming');
          await waitFor('the page to stay at its bottom', async () => (await fromBottom(ctx)) <= 80, 3_000);
          // Parts drawn at fixed pixel sizes grow with the text.
          const [send1, icon1] = await fixedSizes(ctx);
          assert(Math.abs(send1 / send0 - 1.1) < 0.05 && Math.abs(icon1 / icon0 - 1.1) < 0.05, `the Send button and the top bar's icons should grow by 10%: ${send0}→${send1}, ${icon0}→${icon1}`);
          // VS Code's own size does not change.
          assert((await activityBar()) === bar0, "VS Code's activity bar keeps its size");
          assert(!('window.zoomLevel' in JSON.parse(readFileSync(settingsFile(ctx), 'utf8'))), "VS Code's window zoom is not set");
          await waitFor('the badge to fade', async () => (await count(ctx, '.zoom-badge.visible')) === 0, 5_000);

          // Scrolled up, the same line stays at the top: the same message, the same share of the way through it.
          const anchor = async () =>
            (await page(ctx)).evaluate(() => {
              const top = document.querySelector('.topbar').getBoundingClientRect().bottom;
              const msgs = [...document.querySelectorAll('.conversation .msg')];
              const i = msgs.findIndex((m) => m.getBoundingClientRect().bottom > top + 4);
              const r = msgs[i].getBoundingClientRect();
              return { i, through: (top - r.top) / r.height };
            });
          await (await page(ctx)).evaluate(() => {
            const m = document.querySelectorAll('.conversation .msg')[8];
            const top = document.querySelector('.topbar').getBoundingClientRect().bottom;
            document.body.scrollTop += (m.getBoundingClientRect().top - top - 30) / (Number(document.body.style.zoom) || 1);
          });
          const before = await anchor();
          await ctrlWheel(ctx, 100);
          await waitZoom(ctx, 1, 'Ctrl+wheel the other way to zoom out to 100%');
          const after = await anchor();
          assert(after.i === before.i && Math.abs(after.through - before.through) < 0.03, `the same line should stay at the top: ${JSON.stringify(before)} then ${JSON.stringify(after)}`);
          await ctrlWheel(ctx, 100);
          await waitZoom(ctx, 0.9, 'Ctrl+wheel to zoom out to 90%');
          assert((await text(ctx, '.zoom-badge.visible'))[0] === '90%', 'the badge shows 90%');

          // The limits: 200% and 70%.
          await ctrlWheel(ctx, -100, 12);
          await waitZoom(ctx, 2, 'Ctrl+wheel to stop at 200%');
          await ctrlWheel(ctx, -100);
          await new Promise((r) => setTimeout(r, 400));
          assert((await zoomOf(ctx)) === 2, 'the zoom goes no higher than 200%');
          await ctrlWheel(ctx, 100, 12);
          await waitZoom(ctx, 0.7, 'Ctrl+wheel to stop at 70%');
          await waitFor('the level to reach the setting', async () => zoomInSettings(ctx) === 70, 5_000);

          // Ctrl+0 with the tab's page focused puts it back to 100%.
          const clicked = Date.now();
          await (await page(ctx)).click('.hero h1');
          await waitForKeyboard(ctx, () => page(ctx), 'the transcript to have the keyboard', clicked);
          await (await page(ctx)).press('body', 'Control+0');
          await waitZoom(ctx, 1, 'Ctrl+0 to reset the zoom to 100%');
          assert(await (await page(ctx)).evaluate(() => document.hasFocus()), 'Ctrl+0 left the keyboard in the transcript (it did not focus the side bar)');
          await waitFor('the reset to clear the setting', async () => zoomInSettings(ctx) === undefined, 5_000);
        } finally {
          await putZoomBack(ctx);
        }
      },
    },
    {
      name: 'transcript-zoom-tabs-and-persistence',
      prompt: ZOOM_TABS_PROMPT,
      log: (info) => logOf(info, zoomLog(ZOOM_TABS_PROMPT)),
      async run(ctx) {
        const other = ctx.fixtures.zoomOther;
        try {
          // This session in a tab of its own, the other in the preview tab beside it.
          const side = await sidebar(ctx);
          await side.dblclick(`.card[data-id$=":${ctx.id}"]`);
          await waitFor('the session to get a tab of its own', async () => !(await (await transcript(ctx)).$('[data-cmd="keepOpen"]')));
          await (await sidebar(ctx)).click(`.card[data-id$=":${other.id}"]`);
          await transcriptOf(ctx, other.id, 'the other transcript');
          await waitFor('two transcript tabs', async () => (await ctx.page.locator('.part.editor .tabs-container .tab').count()) === 2);

          // The commands zoom every open transcript tab, the one in front and the one behind it.
          await palette(ctx, 'SessionsAI: Zoom In Transcript');
          await waitZoom(ctx, 1.1, 'Zoom In Transcript to zoom the tab behind to 110%');
          const otherZoom = async () => (await transcriptOf(ctx, other.id)).evaluate(() => Number(getComputedStyle(document.body).zoom) || 1);
          await waitFor('the tab in front to be at 110%', async () => Math.abs((await otherZoom()) - 1.1) < 0.001, 10_000);
          await palette(ctx, 'SessionsAI: Zoom In Transcript');
          await waitZoom(ctx, 1.25, 'a second Zoom In Transcript to reach 125%');
          await waitFor('the tab in front to be at 125%', async () => Math.abs((await otherZoom()) - 1.25) < 0.001, 10_000);
          await waitFor('the level to be saved in the transcriptZoom setting', async () => zoomInSettings(ctx) === 125, 5_000);

          // Kept when the tabs close and the transcript opens again, and when the page is reloaded.
          await resetWorkbench(ctx.page);
          await openTranscript(ctx);
          assert(Math.abs((await zoomOf(ctx)) - 1.25) < 0.001, 'a transcript opened again starts at the saved 125%');
          await (await page(ctx)).evaluate(() => (window.__e2eBefore = true));
          await (await page(ctx)).click('.topbar [data-cmd="refresh"]');
          await waitFor('the page to be reloaded', async () => (await page(ctx)).evaluate(() => window.__e2eBefore !== true), 10_000);
          assert(Math.abs((await zoomOf(ctx)) - 1.25) < 0.001, 'the reloaded page is still at 125%');

          await palette(ctx, 'SessionsAI: Zoom Out Transcript');
          await waitZoom(ctx, 1.1, 'Zoom Out Transcript to go back to 110%');
          await palette(ctx, 'SessionsAI: Reset Transcript Zoom');
          await waitZoom(ctx, 1, 'Reset Transcript Zoom to go back to 100%');
          await waitFor('the reset to clear the setting', async () => zoomInSettings(ctx) === undefined, 5_000);

          // The setting changed by hand (settings.json, or another window) reaches the open tab too.
          editZoomSetting(ctx, 150);
          await waitZoom(ctx, 1.5, 'the tab to follow transcriptZoom set to 150 in settings.json');
          editZoomSetting(ctx, undefined);
          await waitZoom(ctx, 1, 'the tab to go back to 100% once the setting is removed');
        } finally {
          await putZoomBack(ctx);
        }
      },
    },
    {
      name: 'transcript-zoom-stats-in-top-bar',
      prompt: ZOOM_STATS_PROMPT,
      log: (info) => logOf(info, zoomLog(ZOOM_STATS_PROMPT)),
      async run(ctx) {
        /** Scrolls so the hero's bottom edge sits `gap` px below the top bar's (above it when negative). */
        const heroAt = async (gap) =>
          (await page(ctx)).evaluate((gap) => {
            const bar = document.querySelector('.topbar').getBoundingClientRect().bottom;
            const hero = document.querySelector('.hero').getBoundingClientRect().bottom;
            document.body.scrollTop += (hero - (bar + gap)) / (Number(document.body.style.zoom) || 1);
          }, gap);
        const statsInBar = async () => (await page(ctx)).evaluate(() => document.body.classList.contains('hero-hidden'));
        /** The stats move into the top bar just as the hero goes under it, not sooner or later. */
        const checkEdge = async (level) => {
          await heroAt(10);
          await waitFor(`at ${level}, the stats to stay out of the top bar while the hero shows 10 px under it`, async () => !(await statsInBar()), 3_000);
          await heroAt(-10);
          await waitFor(`at ${level}, the stats to move into the top bar once the hero is 10 px under it`, statsInBar, 3_000);
          await heroAt(10);
          await waitFor(`at ${level}, the stats to leave the top bar when the hero shows again`, async () => !(await statsInBar()), 3_000);
        };
        try {
          await openTranscript(ctx);
          assert((await zoomOf(ctx)) === 1, 'the transcript starts at 100%');
          const barHeight = async () => (await page(ctx)).evaluate(() => document.querySelector('.topbar').getBoundingClientRect().height);
          const bar0 = await barHeight();
          await checkEdge('100%');

          // Zoomed in, the bar is taller: the point the stats move at moves with it.
          await ctrlWheel(ctx, -100, 3);
          await waitZoom(ctx, 1.5, 'Ctrl+wheel to zoom in to 150%');
          const bar1 = await barHeight();
          // More than the 10 px either side checked, so a point measured at the 100% height would fail the check.
          assert(bar1 - bar0 > 12, `the top bar should be more than 12 px taller at 150%: ${bar0} then ${bar1}`);
          await checkEdge('150%');

          // And back down, without the page being rebuilt in between.
          await ctrlWheel(ctx, 100, 3);
          await waitZoom(ctx, 1, 'Ctrl+wheel to zoom back out to 100%');
          await checkEdge('100% again');
        } finally {
          await putZoomBack(ctx);
        }
      },
    },
    {
      name: 'transcript-top-bar-figures-narrow',
      prompt: NARROW_PROMPT,
      log: (info) => logOf(info, narrowLog),
      async run(ctx) {
        const was = await windowSize(ctx);
        try {
          await openTranscript(ctx);
          await waitFor(
            'the figures in the top bar, with the cache counting down',
            async () =>
              (await page(ctx)).evaluate(
                () => document.body.classList.contains('hero-hidden') && /^cache \d+m left$/.test(document.querySelector('.strip-stats .cache [data-cache-short]')?.textContent || ''),
              ),
            10_000,
          );
          const figure = (view, label) => view.figures.find((f) => f.title.startsWith(label));
          const order = ['Model', 'Permission mode this session last ran in', 'Context window at the last request', 'Cache', 'Cost at Claude API prices', 'Tokens in and out'];

          // Room to spare: every figure whole, as before.
          await setRoom(ctx, (need) => need + 40);
          let view = await stripView(ctx);
          assert(figure(view, 'Permission mode')?.text === 'Accept edits', `the top bar's mode says "${figure(view, 'Permission mode')?.text}", not Accept edits`);
          assert(view.figures.length === order.length && order.every((label, i) => view.figures[i].title.startsWith(label)), `the top bar's figures are ${view.figures.map((f) => f.title).join(' | ')}`);
          assertNoneClipped(view, 'with room to spare');
          assert(view.figures.every((f) => !f.cut), `with room to spare, a figure is cut short: ${view.figures.filter((f) => f.cut).map((f) => f.text).join(', ')}`);
          const tokens = figure(view, 'Tokens in and out').text;
          assert(/^\S+ in · \S+ out$/.test(tokens), `the tokens figure says "${tokens}"`);

          // 60 px short: the last figure, the tokens, gives them up alone, and still ends in an ellipsis.
          await setRoom(ctx, (need) => need - 60);
          await waitFor('the tokens figure to be cut short', async () => figure(await stripView(ctx), 'Tokens in and out').cut, 5_000);
          view = await stripView(ctx);
          assertNoneClipped(view, '60 px short');
          assert(figure(view, 'Tokens in and out').title === `Tokens in and out: ${tokens}`, `the tokens figure's title is "${figure(view, 'Tokens in and out').title}"`);
          const cut = view.figures.filter((f) => f.cut).map((f) => f.title.split(':')[0]);
          assert(cut.length === 1, `60 px short, more than the tokens figure is cut short: ${cut.join(', ')}`);

          // 150 px short, more than the tokens and the cache can give together (each keeps its icon and a character
          // or two; the cost is too short to give any): the context is cut short too, the model and the mode before it
          // stay whole, and none is clipped.
          await setRoom(ctx, (need) => need - 150);
          await waitFor('a third figure to be cut short', async () => (await stripView(ctx)).figures.filter((f) => f.cut).length > 2, 5_000);
          view = await stripView(ctx);
          assertNoneClipped(view, '150 px short');
          const states = view.figures.map((f) => (f.cut ? 'cut' : 'whole'));
          assert(
            states[0] === 'whole' && states[1] === 'whole' && states[2] === 'cut' && states[3] === 'cut' && states[5] === 'cut',
            `150 px short, the figures are ${states.join(', ')}`,
          );

          // 320 px short, more than every figure cut short can give: the last ones are left out, never clipped.
          await setRoom(ctx, (need) => need - 320);
          await waitFor('a figure to be left out', async () => (await stripView(ctx)).figures.some((f) => !f.shown), 5_000);
          view = await stripView(ctx);
          assertNoneClipped(view, '320 px short', { hiding: true });
          const shown = view.figures.map((f) => f.shown);
          assert(shown.indexOf(false) === shown.lastIndexOf(true) + 1, `320 px short, a figure is left out before one that shows: ${shown.join(', ')}`);

          // And back: whole again.
          await setRoom(ctx, (need) => need + 40);
          await waitFor('every figure to be whole again', async () => (await stripView(ctx)).figures.every((f) => f.shown && !f.cut), 5_000);
          assertNoneClipped(await stripView(ctx), 'with room again');
        } finally {
          await setWindowWidth(ctx, was.w, was.h);
          if (was.maximized) await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize());
          await new Promise((r) => setTimeout(r, 500));
        }
      },
    },
    {
      name: 'transcript-pin-header',
      prompt: PIN_PROMPT,
      log: (info) => logOf(info, zoomLog(PIN_PROMPT)),
      async run(ctx) {
        /** Where the header and the bar end, and whether the compact stats show under the bar. */
        const layout = async () =>
          (await page(ctx)).evaluate(() => ({
            bar: document.querySelector('.topbar').getBoundingClientRect().bottom,
            heroTop: document.querySelector('.hero').getBoundingClientRect().top,
            heroBottom: document.querySelector('.hero').getBoundingClientRect().bottom,
            pinned: document.body.classList.contains('header-pinned'),
            statsInBar: document.body.classList.contains('hero-hidden'),
            pressed: document.getElementById('pin-header').getAttribute('aria-pressed'),
          }));
        const toEnd = async () => scrollPage(ctx, 'end');
        try {
          await openTranscript(ctx);
          let l = await layout();
          assert(!l.pinned && l.pressed === 'false', `the header should start unpinned: ${JSON.stringify(l)}`);

          // Pinned, the header stays right under the bar at the end of the page, and the compact stats stay hidden.
          await (await page(ctx)).click('#pin-header');
          await waitFor('the header to pin', async () => (await layout()).pinned && (await layout()).pressed === 'true', 3_000);
          await toEnd();
          await waitFor('the header to sit right under the top bar at the end of the page', async () => {
            l = await layout();
            return Math.abs(l.heroTop - l.bar) <= 2 && l.heroBottom > l.bar + 100 && !l.statsInBar;
          }, 3_000).catch(() => assert(false, `the pinned header should sit under the bar with the stats out of it: ${JSON.stringify(l)}`));

          // A prompt jumped to from the details panel lands just below the pinned header, not under it.
          if (!(await (await page(ctx)).$eval('body', (b) => b.classList.contains('side-open')))) await (await page(ctx)).click('#side-toggle');
          await waitFor('the details panel to open', async () => (await page(ctx)).isVisible('#side-body'));
          const row = 'details[data-section="prompts"] .side-row.prompt >> nth=3';
          const target = await (await page(ctx)).$$eval('details[data-section="prompts"] .side-row.prompt', (as) => as[3].dataset.jump);
          await (await page(ctx)).click(row);
          let top;
          await waitFor(`the page to scroll ${target} just below the pinned header`, async () => {
            l = await layout();
            top = await (await page(ctx)).$eval(`#${target}`, (m) => m.getBoundingClientRect().top);
            return top >= l.heroBottom - 1 && top - l.heroBottom < 40;
          }, 3_000).catch(() => assert(false, `${target} should start just below the header's bottom (${l.heroBottom}), at ${top}`));

          // Unpinned again, the header scrolls away and the stats move into the bar as before.
          await (await page(ctx)).click('#pin-header');
          await waitFor('the header to unpin', async () => !(await layout()).pinned && (await layout()).pressed === 'false', 3_000);
          await toEnd();
          await waitFor('the stats to move into the top bar once the header scrolls away', async () => (await layout()).statsInBar, 3_000);
        } finally {
          // The setting is shared by every tab and kept: leave it off for the scenarios after this one.
          if ((await layout().catch(() => ({}))).pinned) await (await page(ctx)).click('#pin-header');
        }
      },
    },
    {
      name: 'transcript-keep-warm-tile',
      prompt: KEEP_WARM_PROMPT,
      log: (info) => logOf(info, warmLog(KEEP_WARM_PROMPT, false)),
      async run(ctx) {
        await freshenWarmLog(ctx);
        await openTranscript(ctx);
        await waitFor('the cache tile to offer keep-warm', async () => (await cacheView(ctx)).offer);
        let v = await cacheView(ctx);
        assert(/^\d+m left$/.test(v.value) && !v.stop && !v.note, `the tile before: ${JSON.stringify(v)}`);
        // The tile's click opens the menu: the four durations, each with what it costs.
        await (await page(ctx)).click('.stat.cache');
        await atPicker(ctx, KEEP_WARM_TITLE);
        const rows = await pickerRows(ctx);
        assert(JSON.stringify(rows.map((r) => r.label)) === JSON.stringify(KEEP_WARM_DURATIONS), `the menu: ${JSON.stringify(rows)}`);
        assert(rows[0].description === 'no refresh needed in that time', `30 min: ${rows[0].description}`);
        assert(/^about \d+ refresh(es)?, \$\d/.test(rows[1].description), `1 hour: ${rows[1].description}`);
        assert(/a refresh, every 50 min, up to the \$1\.00 cap$/.test(rows[3].description), `until stopped: ${rows[3].description}`);
        await pick(ctx, KEEP_WARM_TITLE, 'Keep warm for 1 hour');
        // Kept warm: until when, the spend this run, the countdown, and Stop.
        await waitFor('the tile to say it is kept warm', async () => /^Kept warm until \d/.test((await cacheView(ctx)).value));
        v = await cacheView(ctx);
        assert(/^\d+m left · \$0\.00 of \$1\.00 this run · 1-hour cache$/.test(v.sub), `the tile's sub line: ${v.sub}`);
        assert(v.stop, 'the tile has Stop');
        assert(/^kept warm · \d+m left$/.test(v.timer), `the top-bar timer: ${v.timer}`);
        // Stop: the tile is the countdown again, and says keep-warm stopped.
        await (await page(ctx)).click('.stat.cache [data-cmd="keepWarmStop"]');
        await waitFor('the tile to say keep-warm stopped', async () => (await cacheView(ctx)).note === 'Stopped keeping the cache warm.');
        v = await cacheView(ctx);
        assert(/^\d+m left$/.test(v.value) && !v.stop && v.offer, `the tile after Stop: ${JSON.stringify(v)}`);
        assert(!(await quickInput(ctx).isVisible()), 'Stop opened no menu');
        assertNoPing(ctx);
      },
    },
    {
      name: 'transcript-keep-warm-timer-and-chevron',
      prompt: KEEP_WARM_MENUS_PROMPT,
      log: (info) => logOf(info, warmLog(KEEP_WARM_MENUS_PROMPT, true)),
      async run(ctx) {
        await openTranscript(ctx);
        // Scrolled down, the top bar has the compact stats; its cache timer opens the menu, and does not scroll to the top.
        await scrollPage(ctx, 'end');
        await waitFor('the stats to move into the top bar', async () => (await page(ctx)).evaluate(() => document.body.classList.contains('hero-hidden')));
        await waitFor('the timer to offer keep-warm', async () => (await cacheView(ctx)).timerOffer);
        await (await page(ctx)).click('.topbar-stats .cache');
        await atPicker(ctx, KEEP_WARM_TITLE);
        assert(JSON.stringify((await pickerRows(ctx)).map((r) => r.label)) === JSON.stringify(KEEP_WARM_DURATIONS), 'the timer opens the same menu');
        await ctx.page.keyboard.press('Escape');
        await waitFor('the picker to close', async () => !(await quickInput(ctx).isVisible()), 10_000);
        assert((await scrolledBy(ctx)) > 100, 'the timer did not scroll the page to the top');
        assert(!(await cacheView(ctx)).stop, 'Escape started nothing');
        // The top bar's ⌄ ends with a keep-warm entry, which opens the same menu.
        await (await page(ctx)).click('.topbar [data-cmd="continueInNewSessionWithModel"]');
        await atPicker(ctx, 'Continue in New Session: tool');
        const tools = await pickerRows(ctx);
        assert(tools.at(-1)?.label === 'Keep prompt cache warm…', `the ⌄ menu: ${JSON.stringify(tools)}`);
        await pick(ctx, 'Continue in New Session: tool', 'Keep prompt cache warm…');
        await pick(ctx, KEEP_WARM_TITLE, 'Keep warm until I stop');
        await waitFor('the timer to say it is kept warm', async () => /^kept warm · \d+m left$/.test((await cacheView(ctx)).timer));
        assert((await cacheView(ctx)).value === 'Kept warm until you stop', `the tile: ${(await cacheView(ctx)).value}`);
        // The menu again, from the timer: Stop comes first.
        await (await page(ctx)).click('.topbar-stats .cache');
        await atPicker(ctx, KEEP_WARM_TITLE);
        assert((await pickerRows(ctx))[0]?.label === 'Stop keeping warm', `the menu while kept warm: ${JSON.stringify(await pickerRows(ctx))}`);
        await pick(ctx, KEEP_WARM_TITLE, 'Stop keeping warm');
        await waitFor('the timer to stop saying kept warm', async () => /^cache \d+m left$/.test((await cacheView(ctx)).timer));
        assertNoPing(ctx);
      },
    },
    {
      name: 'transcript-keep-warm-custom-hours',
      prompt: KEEP_WARM_CUSTOM_PROMPT,
      log: (info) => logOf(info, warmLog(KEEP_WARM_CUSTOM_PROMPT, false)),
      async run(ctx) {
        await openTranscript(ctx);
        await waitFor('the cache tile to offer keep-warm', async () => (await cacheView(ctx)).offer);
        // The menu's last choice asks for hours, with the same cold-resume line as the others.
        await (await page(ctx)).click('.stat.cache');
        await atPicker(ctx, KEEP_WARM_TITLE);
        const rows = await pickerRows(ctx);
        assert(rows.at(-1)?.label === KEEP_WARM_CUSTOM && rows.at(-1).description === 'enter a number of hours, up to 24', `the menu: ${JSON.stringify(rows)}`);
        await pickCustomHours(ctx);
        // The input box: same title, the per-refresh cost and the cap in its prompt.
        const prompt = ((await quickInput(ctx).innerText()) || '').replace(/\s+/g, ' ');
        assert(prompt.includes(KEEP_WARM_TITLE), `the box's title: ${prompt}`);
        assert(/a refresh, every 50 min, up to the \$1\.00 cap/.test(prompt), `the box's prompt: ${prompt}`);
        // Escape starts nothing.
        await ctx.page.keyboard.press('Escape');
        await waitFor('the box to close', async () => !(await quickInput(ctx).isVisible()), 10_000);
        assert(!(await cacheView(ctx)).stop, 'Escape started nothing');
        // Again: too many hours is refused, with the reason; a valid number shows the run's end and estimate.
        await (await page(ctx)).click('.stat.cache');
        await pickCustomHours(ctx);
        const box = await hoursBox(ctx);
        await box.input.fill('25');
        await waitFor('the box to refuse 25 hours', async () => /Enter at most 24 hours/.test((await hoursBox(ctx)).message), 5_000, 100);
        await ctx.page.keyboard.press('Enter');
        assert(await quickInput(ctx).isVisible(), 'Enter on a refused value keeps the box open');
        // Under a minute names the minimum; an empty box says what to enter and Enter keeps it open.
        await box.input.fill('0.0001');
        await waitFor('the box to refuse a tiny run', async () => /Enter at least 1 minute/.test((await hoursBox(ctx)).message), 5_000, 100);
        await box.input.fill('');
        await ctx.page.keyboard.press('Enter');
        await waitFor('the box to ask for hours', async () => /Enter a number of hours/.test((await hoursBox(ctx)).message), 5_000, 100);
        assert(await quickInput(ctx).isVisible(), 'Enter on an empty box keeps it open');
        await box.input.fill('2.5');
        await waitFor('the box to show the estimate', async () => /^Kept warm until .+: about \d+ refresh/.test((await hoursBox(ctx)).message), 5_000, 100);
        await ctx.page.keyboard.press('Enter');
        await waitFor('the box to close', async () => !(await quickInput(ctx).isVisible()), 10_000);
        // The tile ends the run two and a half hours from now, as the page writes a time of day.
        const started = Date.now();
        await waitFor('the tile to say it is kept warm', async () => /^Kept warm until \d/.test((await cacheView(ctx)).value));
        const v = await cacheView(ctx);
        const ends = await (await page(ctx)).evaluate(
          (ats) => ats.map((at) => `Kept warm until ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`),
          [-60_000, 0, 60_000].map((d) => started + 2.5 * 3_600_000 + d),
        );
        assert(ends.includes(v.value), `the tile's end time: ${v.value}, expected one of ${JSON.stringify(ends)}`);
        assert(/ · \$0\.00 of \$1\.00 this run · /.test(v.sub) && v.stop, `the tile while kept warm: ${JSON.stringify(v)}`);
        await (await page(ctx)).click('.stat.cache [data-cmd="keepWarmStop"]');
        await waitFor('the tile to say keep-warm stopped', async () => (await cacheView(ctx)).note === 'Stopped keeping the cache warm.');
        assertNoPing(ctx);
      },
    },
    {
      name: 'transcript-kept-warm-cache-not-expired',
      prompt: KEPT_WARM_PAST_LOG_PROMPT,
      log: (info) => logOf(info, coldLog(KEPT_WARM_PAST_LOG_PROMPT)),
      async run(ctx) {
        await openTranscript(ctx);
        // The log's 5-minute cache lapsed 5 minutes ago, on a 150k context: the line under the box says so.
        await waitFor('the line under the box to say the cache has expired', async () => EXPIRED.test(await composerLine(ctx)));
        assert((await cacheView(ctx)).value === 'Expired', `the tile: ${(await cacheView(ctx)).value}`);
        // Chat here always continues this session, so Send's default only shows on a target that resumes it in a
        // terminal: there, the expired cache on a context this large makes the default a handoff.
        const frame = await page(ctx);
        if (await frame.$eval('#composer-menu', (m) => m.hidden)) await frame.click('#composer-more');
        await frame.click('#composer-menu [data-target="claude"]');
        await waitFor('the line to offer a handoff for the expired cache', async () => {
          const line = await composerLine(ctx);
          return HANDOFF.test(line) && EXPIRED.test(line);
        });
        // Keep-warm's refresh lands, as the extension posts it: the log never sees it, so only keep-warm's expiry moves.
        // The default goes back to resuming this session, the line drops the expired reason, and the tile counts down
        // from the refresh, all without a reload.
        await postKeepWarm(ctx, { active: true, state: 'warm', expiresAt: 40 * 60_000, spent: '$0.0274 of $1.00 this run', pings: 1 });
        await waitFor('the line to resume this session', async () => RESUMES.test(await composerLine(ctx)));
        let line = await composerLine(ctx);
        assert(!HANDOFF.test(line) && !EXPIRED.test(line), `the default while kept warm: ${line}`);
        let v = await cacheView(ctx);
        assert(v.value === 'Kept warm until you stop' && /^\d+m left · \$0\.0274 of \$1\.00 this run/.test(v.sub), `the tile while kept warm: ${JSON.stringify(v)}`);
        // Keep-warm stops, and its last refresh has lapsed too: the default is a handoff again, for the expired cache.
        await postKeepWarm(ctx, { active: false, expiresAt: -60_000, spent: '$0.0274 of $1.00 this run', pings: 1, note: { text: 'Stopped keeping the cache warm.', tone: 'info' } });
        await waitFor('the line to offer a handoff again', async () => {
          const l = await composerLine(ctx);
          return HANDOFF.test(l) && EXPIRED.test(l);
        });
        line = await composerLine(ctx);
        assert(!RESUMES.test(line), `the default after keep-warm stopped: ${line}`);
        v = await cacheView(ctx);
        assert(v.value === 'Expired' && !v.stop, `the tile after keep-warm stopped: ${JSON.stringify(v)}`);
        assertNoPing(ctx);
      },
    },
    {
      name: 'transcript-quote-in-reply',
      prompt: QUOTE_PROMPT,
      log: (info) => logOf(info, (log) => {
        log.user(0, QUOTE_PROMPT);
        log.text(5, 'Quotable first line.\n\nQuotable second line.');
      }),
      async run(ctx) {
        await openTranscript(ctx);
        const frame = await page(ctx);
        const button = async () => (await page(ctx)).evaluate(() => {
          const b = document.getElementById('quote-reply');
          const r = b?.getBoundingClientRect();
          return b && { shown: !b.hidden, top: r.top, bottom: r.bottom, height: window.innerHeight };
        });
        assert((await button())?.shown === false, `Quote in reply shows with nothing selected: ${JSON.stringify(await button())}`);
        // Something typed already, with the cursor after it: the quote goes in there, on lines of its own.
        await frame.fill('#composer-input', 'About this:');
        // Text selected in the message box offers nothing.
        await frame.evaluate(() => document.getElementById('composer-input').select());
        await new Promise((r) => setTimeout(r, 300));
        assert(!(await button()).shown, 'Quote in reply shows for text selected in the message box');
        await frame.evaluate(() => {
          const input = document.getElementById('composer-input');
          input.setSelectionRange(input.value.length, input.value.length);
        });
        // Text selected outside the conversation offers nothing: the header, the top bar, the side panel (opened first),
        // and a selection that starts in the conversation but ends in the header. A selection made in script is enough,
        // since it is the page's own selection that decides.
        // Open already where the tab is wide enough to dock it, and then the click would close it (SA-859).
        if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
        await frame.waitForSelector('#side-body', { state: 'visible' });
        const selectOutside = (selector, from) => frame.evaluate(([sel, start]) => {
          const el = document.querySelector(sel);
          const s = window.getSelection();
          if (start) {
            const reply = document.querySelector('.conversation .msg.assistant .md p');
            s.setBaseAndExtent(reply.firstChild, 0, el, el.childNodes.length);
          } else {
            s.selectAllChildren(el);
          }
          return s.toString().trim().length;
        }, [selector, from]);
        for (const [what, selector, from] of [
          ['the header', '.hero', false],
          ['the top bar title', '.topbar-title', false],
          ['the side panel', '.side-head', false],
          ['a selection running from a reply into the header', '.hero', true],
        ]) {
          assert((await selectOutside(selector, from)) > 0, `nothing is selected in ${what}`);
          await new Promise((r) => setTimeout(r, 300));
          assert(!(await button()).shown, `Quote in reply shows for text selected in ${what}`);
        }
        await frame.evaluate(() => window.getSelection().removeAllRanges());
        await frame.click('#side-close');
        // A reply selected with the mouse, from the start of its first line to the end of its second: the button shows,
        // inside the window.
        const lines = (await page(ctx)).locator('.conversation .msg.assistant .md', { hasText: 'Quotable first line.' }).first().locator('p');
        const first = await lines.nth(0).boundingBox();
        const second = await lines.nth(1).boundingBox();
        await ctx.page.mouse.move(first.x + 1, first.y + first.height / 2);
        await ctx.page.mouse.down();
        await ctx.page.mouse.move(second.x + second.width - 2, second.y + second.height / 2, { steps: 8 });
        await ctx.page.mouse.up();
        await waitFor('Quote in reply to show', async () => (await button()).shown, 5_000);
        const b = await button();
        assert(b.top >= 0 && b.bottom <= b.height, `the button is outside the window: ${JSON.stringify(b)}`);
        await frame.click('#quote-reply');
        await waitFor('the quote to reach the box', async () => /Quotable second line/.test(await (await page(ctx)).inputValue('#composer-input')), 5_000);
        const value = await (await page(ctx)).inputValue('#composer-input');
        assert(/^About this:\n\n> Quotable first line\.\n(>\n)*> Quotable second line\.\n\n$/.test(value), `the box holds ${JSON.stringify(value)}`);
        const after = await (await page(ctx)).evaluate(() => {
          const input = document.getElementById('composer-input');
          return { focused: document.activeElement === input, caret: input.selectionStart, length: input.value.length, selected: !window.getSelection().isCollapsed, shown: !document.getElementById('quote-reply').hidden };
        });
        assert(after.focused && after.caret === after.length, `the cursor is not after the quote in the box: ${JSON.stringify(after)}`);
        assert(!after.selected && !after.shown, `the selection or the button is left: ${JSON.stringify(after)}`);
        // Nothing was sent.
        await new Promise((r) => setTimeout(r, 500));
        assertNoPing(ctx);
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'terminal-resume'), 'a terminal started');
        await (await page(ctx)).fill('#composer-input', '');
      },
    },
    {
      name: 'transcript-copy-and-reveal-from-chevron',
      prompt: 'E2E transcript copy and reveal from the chevron',
      async run(ctx) {
        await openTranscriptSettled(ctx);
        const TOOL = 'Continue in New Session: tool';
        const chevron = async () => {
          await (await page(ctx)).click('.topbar [data-cmd="continueInNewSessionWithModel"]');
          await atPicker(ctx, TOOL);
        };
        // After the tools: copy the resume command, copy the log's path, reveal the log (no keep-warm: the cache is cold).
        await chevron();
        const rows = await pickerRows(ctx);
        const labels = rows.map((r) => r.label);
        const at = labels.indexOf('Copy resume command');
        assert(at > 0 && JSON.stringify(labels.slice(at)) === JSON.stringify(['Copy resume command', 'Copy log path', 'Reveal log in file explorer']), `the ⌄ menu: ${JSON.stringify(rows)}`);
        assert(rows[at].description.endsWith(`--resume ${ctx.id}`), `the resume command's description: ${rows[at].description}`);
        const resume = await copied(ctx, () => pick(ctx, TOOL, 'Copy resume command'), 'the resume command');
        assert(resume.startsWith(`cd "${ctx.s.work}" && `) && resume.endsWith(`--resume ${ctx.id}`), `copied ${JSON.stringify(resume)}`);
        const log = logPath(ctx.s, ctx.id);
        const file = await copied(ctx, async () => {
          await chevron();
          await pick(ctx, TOOL, 'Copy log path');
        }, 'the log path');
        assert(file === log, `copied ${JSON.stringify(file)}, not the log ${log}`);
        const before = events(ctx.s).length;
        await chevron();
        await pick(ctx, TOOL, 'Reveal log in file explorer');
        const shown = await waitFor('Reveal log to show the log', () => events(ctx.s).slice(before).find((e) => e.event === 'reveal-log'), 10_000);
        assert(shown.file === log, `revealed ${shown.file}, not ${log}`);
        // None of them continued or resumed anything.
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'terminal-resume'), 'a terminal started');
        assertNoPing(ctx);
      },
    },
    {
      name: 'transcript-picker-before-load-stays',
      prompt: 'E2E transcript picker opened before the page loads',
      async run(ctx) {
        const TOOL = 'Continue in New Session: tool';
        // The extension focuses a new tab again only when its page loads within 1.5 s, so a slower try proves nothing.
        for (let attempt = 1; ; attempt++) {
          const since = Date.now();
          const held = await holdNextPageLoad(ctx);
          const [, frame] = await Promise.all([
            openTranscript(ctx),
            held.frame(`body[data-session*="${ctx.id}"] .topbar [data-cmd="continueInNewSessionWithModel"]`).then(async (f) => {
              await f.click('.topbar [data-cmd="continueInNewSessionWithModel"]');
              await atPicker(ctx, TOOL);
              assert(!events(ctx.s).some((e) => e.event === 'focus-on-load' && e.session === ctx.id && e.t >= since), 'the picker opened before the page loaded');
              await held.release(f);
              return f;
            }),
          ]).finally(() => held.stop());
          const loaded = await waitFor(
            "the extension to act on the new tab's first page load",
            () => events(ctx.s).find((e) => e.event === 'focus-on-load' && e.session === ctx.id && e.t >= since),
            10_000,
          );
          if (loaded.sinceSetMs > 1_500 && attempt < 3) {
            console.log(`     note: the page loaded ${loaded.sinceSetMs} ms after it was set, too late to be focused again; trying once more`);
            await resetWorkbench(ctx.page);
            continue;
          }
          // Nothing but the click in the page stands in the way of the focus that closed the picker (SA-473).
          assert(loaded.first && loaded.active && loaded.focusMovesSinceOpen === 0 && loaded.sinceSetMs <= 1_500, `the page's load would focus the tab: ${JSON.stringify(loaded)}`);
          // Long enough for a focus moving into the page to close the picker.
          await new Promise((r) => setTimeout(r, 500));
          assert(await pickerShowing(ctx, TOOL), `the picker is still open once the page has loaded: ${JSON.stringify(loaded)}`);
          assert(loaded.touched === true && loaded.refocused === false, `the click kept the tab from being focused again: ${JSON.stringify(loaded)}`);
          const log = logPath(ctx.s, ctx.id);
          const file = await copied(ctx, () => pick(ctx, TOOL, 'Copy log path'), 'the log path');
          assert(file === log, `copied ${JSON.stringify(file)}, not the log ${log}`);
          assert(!frame.isDetached(), 'the page is still the one clicked');
          break;
        }
        assertNoPing(ctx);
      },
    },
  ],
};
