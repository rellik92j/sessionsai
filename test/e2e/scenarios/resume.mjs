// The resume area: what README's "Pick up where you left off" and "Reply from the transcript" describe, plus New Claude
// Code Session. Resume Session, Continue in New Session (with or without a tool, model, effort and agent), the message
// box's Send menu, and New Claude Code Session, each through the entry points that reach it. See docs/dev/e2e.md.
//
// Nothing here runs a real claude. The terminal they open runs the harness's terminal stub, which records its arguments
// and the folder it started in as a `terminal-resume` event; the Claude Code chat is the stand-in extension, which
// records `claude-code-open`. A scenario reads those, so it checks what the CLI would have been given, not just that a
// terminal appeared. The sessions are the harness's default two-record ones (a prompt and "Ready when you are."), one
// per scenario. The scenarios whose agent step lists agents write two synthetic ones while they run (`withAgents`).
//
// Entry points that do not exist: package.json hides Resume Session and the Continue commands from the command
// palette (`when: false`), so the palette reaches this area only through New Claude Code Session and Search Sessions
// (whose rows have a Resume button). Those are the palette scenarios below.

import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assert, clickCardAction, click, events, frameWith, openCommandPalette, openTranscript, projectDirName, ROOT, sidebar, sidebarMenu, transcript, waitFor } from '../harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- the synthetic agents the pickers list ----------

/** A project agent (in the sandbox's work folder) and a user agent (in CLAUDE_CONFIG_DIR) the agent step lists. */
const agentFiles = (s) => [
  { file: path.join(s.work, '.claude', 'agents', 'e2e-reviewer.md'), name: 'e2e-reviewer', description: 'Reviews the demo folder (a synthetic project agent).' },
  { file: path.join(s.claudeConfig, 'agents', 'e2e-planner.md'), name: 'e2e-planner', description: 'Plans work (a synthetic user agent).' },
];

/**
 * Wraps a scenario's `run` so the synthetic agents exist only while it runs. The sandbox is shared by every area, and
 * with any agent on disk New Session, Chat Here asks for one first (the `chat` area's new-session scenarios do not
 * expect that step), so they are not seeded for the whole run. The extension lists the agents afresh for each picker.
 */
function withAgents(run) {
  return async (ctx) => {
    const files = agentFiles(ctx.s);
    for (const { file, name, description } of files) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\nYou are a synthetic agent for the end-to-end tests.\n`);
    }
    try {
      await run(ctx);
    } finally {
      for (const { file } of files) rmSync(file, { force: true });
    }
  };
}

const COPILOT_CLAUDE_NOTE = '.claude/agents · written for Claude Code, some tools may not work';
/** The frontmatter of the worker Add Agents writes, which names its tools for both (SA-881). */
const ADDED_WORKER = /^---\r?\n([\s\S]*?)\r?\n\{\{FRONTMATTER\}\}/.exec(readFileSync(path.join(ROOT, 'templates', 'agents', 'worker.md'), 'utf8'))[1];

/**
 * The same for the agents Copilot CLI finds (SA-676): two of the project's, one of the user's in COPILOT_HOME, and one that
 * is not offered. Copilot CLI looks in the parents of a folder too, up to a repository's root, so the work folder has a
 * `.git` meanwhile: without one the list would go on into the real home folder. `more` has further ones for `.claude/agents`,
 * each file's frontmatter by its name.
 */
function withCopilotAgents(run, more = {}) {
  return async (ctx) => {
    const git = path.join(ctx.s.work, '.git');
    const github = path.join(ctx.s.work, '.github');
    const agent = (file, front) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `---\n${front}\n---\nYou are a synthetic agent for the end-to-end tests.\n`);
      return file;
    };
    mkdirSync(git);
    const files = [
      agent(path.join(ctx.s.work, '.claude', 'agents', 'e2e-role.md'), 'name: another-name\ndescription: A synthetic role written for Claude Code.'),
      agent(path.join(ctx.s.copilot, 'agents', 'e2e-mine.md'), 'description: A synthetic personal agent.'),
      ...Object.entries(more).map(([name, front]) => agent(path.join(ctx.s.work, '.claude', 'agents', name), front)),
    ];
    agent(path.join(github, 'agents', 'e2e-docs.agent.md'), 'description: Writes the docs (a synthetic project agent).');
    agent(path.join(github, 'agents', 'e2e-quiet.md'), 'description: Not offered.\nuser-invocable: false');
    try {
      await run(ctx);
    } finally {
      for (const file of files) rmSync(file, { force: true });
      for (const dir of [github, git]) rmSync(dir, { recursive: true, force: true });
    }
  };
}

/**
 * A Claude Code session whose log file name has a `&`, which Windows allows. Its id is that name, and the terminal's
 * shell would run what follows the `&` if Resume typed it. Its id differs from the chat area's Copilot CLI one
 * (`e2e00000-shell&…`): a full run seeds both, and a scenario that finds its session by id would get the other.
 */
const SHELL_ID = 'e2e00001-shell&echo-e2e-injected';
const SHELL_PROMPT = 'E2E Claude Code session id with a shell character';
function seedShellId(s) {
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const common = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: s.work, sessionId: SHELL_ID, version: '2.1.332', gitBranch: 'main' };
  const records = [
    { parentUuid: null, ...common, type: 'user', message: { role: 'user', content: SHELL_PROMPT }, uuid: 'e2e00000-5e11-4000-8000-000000000001', timestamp: new Date(dayAgo).toISOString() },
    {
      parentUuid: 'e2e00000-5e11-4000-8000-000000000001',
      ...common,
      type: 'assistant',
      message: { model: 'claude-stand-in', id: 'msg_seed_shell', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Ready when you are.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 5 } },
      uuid: 'e2e00000-5e11-4000-8000-000000000002',
      timestamp: new Date(dayAgo + 2000).toISOString(),
    },
  ];
  const file = path.join(s.claudeConfig, 'projects', projectDirName(s.work), `${SHELL_ID}.jsonl`);
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  utimesSync(file, new Date(dayAgo), new Date(dayAgo));
}

/** The text of the notification toasts showing in the workbench. */
const toastText = (ctx) => ctx.page.locator('.notifications-toasts .notification-toast').allTextContents().then((t) => t.join('\n'));

// ---------- steps ----------

/** The position in the events file now, so a scenario sees only what its own action recorded. */
function mark(ctx) {
  const all = events(ctx.s);
  return all.length ? all[all.length - 1].i + 1 : 0;
}

/** The terminal stub's record of the run an action started (the arguments one by one, and the folder). */
function terminalSince(ctx, since, timeout = 20_000) {
  return waitFor('the terminal stub to be run', () => events(ctx.s).find((e) => e.event === 'terminal-resume' && e.i >= since), timeout);
}

/** The Claude Code chat stand-in's record of being asked to open. */
function chatSince(ctx, since, timeout = 20_000) {
  return waitFor('the Claude Code chat to be asked to open', () => events(ctx.s).find((e) => e.event === 'claude-code-open' && e.i >= since), timeout);
}

/** Nothing was opened (no terminal, no Claude Code chat) since `since`: waits long enough for one to have shown up. */
async function nothingOpened(ctx, since, what) {
  await sleep(2_000);
  const opened = events(ctx.s).filter((e) => (e.event === 'terminal-resume' || e.event === 'claude-code-open') && e.i >= since);
  assert(!opened.length, `${what} opened something anyway: ${JSON.stringify(opened)}`);
}

const realFolder = (p) => {
  const r = realpathSync.native(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

/** The terminal started in the sandbox's work folder, which is the folder every synthetic session was started in. */
function assertInWorkFolder(ctx, ev) {
  assert(realFolder(ev.cwd) === realFolder(ctx.s.work), `the terminal started in ${ev.cwd}, not in ${ctx.s.work}`);
}

/** What a Continue puts after its option flags: `--name "Continued: <title>"` and the handoff as one argument. */
function assertHandoff(ctx, handoff) {
  assert(typeof handoff === 'string' && handoff.startsWith("I'm continuing work from an earlier Claude Code session"), `not a handoff: ${String(handoff).slice(0, 120)}`);
  assert(handoff.includes(`"${ctx.title}"`), 'the handoff does not name the session');
  assert(handoff.includes('Ready when you are.'), "the handoff does not carry the session's last reply");
}

function assertContinued(ctx, ev, flags) {
  const { argv } = ev;
  assert(JSON.stringify(argv.slice(0, flags.length)) === JSON.stringify(flags), `expected the arguments to start with ${JSON.stringify(flags)}, got ${JSON.stringify(argv.slice(0, flags.length + 2))}`);
  assert(argv.length === flags.length + 3, `expected ${flags.length + 3} arguments, got ${argv.length}: ${JSON.stringify(argv.map((a) => a.slice(0, 40)))}`);
  assert(argv[flags.length] === '--name' && argv[flags.length + 1] === `Continued: ${ctx.title}`, `the session is not named "Continued: ${ctx.title}": ${JSON.stringify(argv.slice(flags.length, flags.length + 2))}`);
  assertHandoff(ctx, argv[flags.length + 2]);
  assertInWorkFolder(ctx, ev);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Continue in a new Chat here tab: the stand-in claude's first turn since `since` whose message is a handoff, the
 * `start` record of the process that took it (a new session: no --resume), and the new tab's page once it has taken
 * that session (its log read, so the handoff shows as the first prompt). No terminal or Claude Code chat opened.
 */
async function chatHereSince(ctx, since) {
  const turn = await waitFor(
    'the stand-in to be sent a handoff',
    () => events(ctx.s).find((e) => e.i >= since && e.event === 'turn-start' && String(e.text).startsWith("I'm continuing work")),
    30_000,
  );
  assertHandoff(ctx, turn.text);
  const start = events(ctx.s).find((e) => e.i >= since && e.event === 'start' && e.session === turn.session);
  assert(start && !start.args.includes('--resume'), `the handoff went to a resumed session: ${JSON.stringify(start?.args)}`);
  const frame = await frameWith(ctx.page, `body[data-session="claude:${turn.session}"]`, 'the new Chat here tab, with its session', 30_000);
  await waitFor('the handoff as the tab\'s first prompt', async () => ((await frame.locator('body').innerText()) || '').includes("I'm continuing work from an earlier"), 15_000);
  const opened = events(ctx.s).filter((e) => (e.event === 'terminal-resume' || e.event === 'claude-code-open') && e.i >= since);
  assert(!opened.length, `a terminal or the Claude Code chat opened as well: ${JSON.stringify(opened)}`);
  return { turn, start, frame };
}

/** The one-click Continue's tooltip while it goes to Chat here (continueInNewSessionTarget unset, its default). */
export const CHAT_HERE_CONTINUE_TIP = 'Continue in a new Chat here tab, with a handoff of where this one left off';

/**
 * Runs `fn` with `value` as the `claudeSessions.<key>` user setting, then removes it again, whether `fn` passed or not.
 * Each change returns once VS Code has read it from settings.json: the Claude Code stub reports the settings as VS Code
 * sees them (`settings` events), and this waits for one with the new value rather than for a fixed time.
 */
export async function withSetting(ctx, key, value, fn) {
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const seen = () => events(ctx.s).filter((e) => e.event === 'settings');
  const set = async (v) => {
    await waitFor('the Claude Code stub to report the settings', () => seen().length, 20_000);
    const holds = (e) => JSON.stringify(e.values[key]) === JSON.stringify(v);
    if (holds(seen().at(-1))) return;
    const since = seen().at(-1).i;
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    if (v === undefined) delete settings[`claudeSessions.${key}`];
    else settings[`claudeSessions.${key}`] = v;
    writeFileSync(file, JSON.stringify(settings, null, 2));
    await waitFor(`VS Code to pick up ${key} = ${JSON.stringify(v)}`, () => seen().some((e) => e.i > since && holds(e)), 10_000);
  };
  await set(value);
  try {
    return await fn();
  } catch (err) {
    // Before the setting goes: without the vault folder, say, the window no longer shows what failed (SA-479).
    await ctx.failed?.(err);
    throw err;
  } finally {
    await set(undefined);
  }
}

/**
 * Runs `fn(command)` with `claudeSessions.claudeCommand` naming a `claude.cmd` in a folder of its own that runs the
 * terminal stub (SA-532), then puts the sandbox's own command back. `npm`: as npm installs an older Claude Code, a
 * script of the package that the folder's own node.exe runs. `hand`: one line someone wrote. Windows only.
 */
export async function withCmdShim(ctx, kind, fn) {
  const { handShim, npmNodeShim, PACKAGE } = createRequire(import.meta.url)(path.join(ROOT, 'test', 'helpers', 'cmdShims.js'));
  // claude-terminal.exe, a copy of node.exe, and the stub it runs: neither path has a space (makeSandbox).
  const [exe, stub] = ctx.s.terminalStub.split(' ');
  const dir = path.join(ctx.s.dir, `${kind} shim`);
  const command = path.join(dir, 'claude.cmd');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, PACKAGE), { recursive: true });
  if (kind === 'npm') {
    linkSync(exe, path.join(dir, 'node.exe'));
    writeFileSync(path.join(dir, PACKAGE, 'cli.js'), `import(${JSON.stringify(pathToFileURL(stub).href)});\n`);
  }
  writeFileSync(command, kind === 'npm' ? npmNodeShim(`${PACKAGE}\\cli.js`) : handShim(exe, stub));
  try {
    return await withSetting(ctx, 'claudeCommand', command, () => fn(command));
  } finally {
    // withSetting takes the setting away; the sandbox's own value goes back in its place.
    const file = path.join(ctx.s.userData, 'User', 'settings.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), 'claudeSessions.claudeCommand': ctx.s.terminalStub }, null, 2));
    await waitFor('VS Code to pick up the stub again', () => events(ctx.s).filter((e) => e.event === 'settings').at(-1)?.values.claudeCommand === ctx.s.terminalStub, 10_000);
  }
}

/** The text of the one message file `argv` names, in a folder of its own that `--add-dir` gives (SA-532). */
export function messageFile(argv, which) {
  const dir = argv[argv.indexOf('--add-dir') + 1];
  assert(/claude-sessions-handoffs[\\/]message-[^\\/]+$/.test(dir ?? ''), `no folder for the message: ${JSON.stringify(argv)}`);
  const file = path.join(dir, 'message.md');
  try {
    assert(same(readdirSync(dir), ['message.md']), `${dir} holds ${readdirSync(dir).join(', ')}`);
    assert(argv.at(-1) === `My ${which} message is in ${file}. Read it and do what it asks.`, `the message was ${argv.at(-1)}`);
    return readFileSync(file, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs `fn(dir)` with a throwaway agent vault in the sandbox given to sessions (SA-430): `claudeSessions.agentVault.folder`
 * names it and `agentVault.giveToSessions` is on, then both are removed and the folder deleted. The folder is set
 * before the switch and cleared after it, so neither change makes the extension warn. `vault: false` makes a folder
 * with no `items/`, which is not a vault; `on: false` leaves the switch off.
 */
export async function withAgentVault(ctx, fn, { vault = true, on = true } = {}) {
  const dir = path.join(ctx.s.dir, 'agent-vault');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(vault ? path.join(dir, 'items') : dir, { recursive: true });
  if (vault) writeFileSync(path.join(dir, 'PROTOCOL.md'), '# Synthetic protocol for the end-to-end tests\n');
  try {
    return await withSetting(ctx, 'agentVault.folder', dir, () => (on ? withSetting(ctx, 'agentVault.giveToSessions', true, () => fn(dir)) : fn(dir)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Checks the agent vault server's config as the stand-in or the terminal stub parsed it (`mcpConfig`): one server,
 * `agent-vault`, run by VS Code's executable with the bundled server's launcher and every variable it needs, for `dir`. The
 * throwaway vaults are in no Git repository unless a scenario makes one there, and `VAULT_GIT` says which (SA-499).
 */
export function assertVaultEntry(config, dir, what) {
  assert(config && !config.error, `${what}: no --mcp-config, or one that would not parse: ${JSON.stringify(config)}`);
  assert(JSON.stringify(config.servers) === JSON.stringify(['agent-vault']), `${what}: the servers were ${JSON.stringify(config.servers)}`);
  const e = config.agentVault;
  assert(e?.type === 'stdio' && typeof e.command === 'string' && e.command.length > 0, `${what}: the entry was ${JSON.stringify(e)}`);
  assert(e.args?.length === 1 && /[\\/]dist[\\/]vaultServerMain\.js$/.test(e.args[0]), `${what}: the server was ${JSON.stringify(e.args)}`);
  assert(
    JSON.stringify(e.env) === JSON.stringify({ VAULT_DIR: dir, VAULT_GIT: existsSync(path.join(dir, '.git')) ? '1' : '0', ELECTRON_RUN_AS_NODE: '1' }),
    `${what}: the server's env was ${JSON.stringify(e.env)}`,
  );
}

/**
 * Checks what a Copilot CLI given the agent vault server has in COPILOT_CUSTOM_INSTRUCTIONS_DIRS (SA-523), as the
 * stand-in or the terminal stub noted it: the user's `own` value, if any, then the extension's folder, whose
 * instructions file points at the vault's rules.
 */
export function assertVaultRules(ctx, dirs, what, own) {
  const lead = own === undefined ? '' : `${own},`;
  const dir = dirs?.slice(lead.length) ?? '';
  // VS Code writes its drive letter in lower case.
  const inside = path.relative(ctx.s.userData, dir);
  assert(dirs?.startsWith(lead) && path.isAbsolute(dir) && !/^\.\.|^[A-Za-z]:/.test(inside) && path.basename(dir) === 'copilot-instructions', `${what}: the instructions folders were ${JSON.stringify(dirs)}`);
  const text = readFileSync(path.join(dir, '.github', 'instructions', 'agent-vault.instructions.md'), 'utf8');
  assert(/^---\napplyTo: '\*\*'\n---\nIf you have the agent-vault tools/.test(text) && text.includes('vault_get_protocol'), `${what}: the instructions were ${text}`);
}

/** The session's own transcript tab, not the new Chat here tab, whose title ("Continued: <title>") names it too. */
const sourceTab = (ctx) => transcriptTab(ctx).filter({ hasNotText: 'Continued: ' });

// The quick picks and input boxes the pickers are drawn in, in the workbench page.

const widget = (ctx) => ctx.page.locator('.quick-input-widget');

/**
 * Waits for the picker (`kind` 'list') or input box (`kind` 'input') whose title contains `title`. The two look alike
 * while one replaces the other, so an input box is told by its list being hidden.
 */
async function atStep(ctx, title, kind) {
  await waitFor(
    `the ${kind === 'input' ? 'input box' : 'picker'} "${title}"`,
    async () => {
      const w = widget(ctx);
      if (!(await w.isVisible()) || !((await w.locator('.quick-input-title').first().innerText()) || '').includes(title)) return false;
      const list = await w.locator('.quick-input-list').isVisible();
      return kind === 'input' ? !list : kind === 'list' ? list : true;
    },
    15_000,
    200,
  );
}

/**
 * The labels of the rows the open picker lists: each row's first `.label-name`. VS Code reuses the row elements, and a
 * row with no detail line keeps an earlier picker's in a second one, hidden (SA-547).
 */
async function rowLabels(ctx) {
  const rows = ctx.page.locator('.quick-input-widget .quick-input-list .monaco-list-row');
  return rows.evaluateAll((els) => els.map((r) => (r.querySelector('.label-name')?.textContent ?? '').replace(/\s+/g, ' ').trim()));
}

/** The open picker's rows as [label, description], and whether the description is cut off at the row's end. */
async function describedRows(ctx) {
  const rows = ctx.page.locator('.quick-input-widget .quick-input-list .monaco-list-row');
  return rows.evaluateAll((els) =>
    els.map((r) => {
      const description = r.querySelector('.label-description');
      const range = document.createRange();
      if (description) range.selectNodeContents(description);
      return {
        label: (r.querySelector('.label-name')?.textContent ?? '').trim(),
        description: (description?.textContent ?? '').trim(),
        cut: !!description && range.getBoundingClientRect().right > r.getBoundingClientRect().right,
      };
    }),
  );
}

/** The option's value among the terminal's arguments, or undefined without the option. */
const valueOf = (argv, option) => (argv.includes(option) ? argv[argv.indexOf(option) + 1] : undefined);

const exact = (label) => new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);

/** In the picker titled `title`, clicks the row whose label is exactly `label`. */
async function choose(ctx, title, label) {
  await atStep(ctx, title, 'list');
  const row = ctx.page
    .locator('.quick-input-list .monaco-list-row')
    .filter({ has: ctx.page.locator('.label-name', { hasText: exact(label) }) })
    .first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
}

/** In the input box titled `title`, types `text` and presses Enter. */
async function typeIn(ctx, title, text) {
  await atStep(ctx, title, 'input');
  await widget(ctx).locator('.quick-input-box input').fill(text);
  await ctx.page.keyboard.press('Enter');
}

/**
 * In the input box titled `title`, types `text`, waits for the box's validation message to contain `message`, presses
 * Enter, and checks the box is still open: a value that fails validateInput is never taken.
 */
async function typeRefused(ctx, title, text, message) {
  await atStep(ctx, title, 'input');
  await widget(ctx).locator('.quick-input-box input').fill(text);
  const shown = widget(ctx).locator('.quick-input-message');
  await waitFor(`the box to say "${message}"`, async () => ((await shown.isVisible()) ? await shown.innerText() : '').includes(message), 10_000, 150);
  await ctx.page.keyboard.press('Enter');
  await sleep(500);
  await atStep(ctx, title, 'input');
  const typed = await widget(ctx).locator('.quick-input-box input').inputValue();
  assert(typed === text, `the box no longer holds ${JSON.stringify(text)} after Enter: ${JSON.stringify(typed)}`);
}

/** Cancels the open picker or input box with Escape and waits for it to close. */
async function cancelStep(ctx) {
  await ctx.page.keyboard.press('Escape');
  await waitFor('the picker to close', async () => !(await widget(ctx).isVisible()), 10_000, 150);
}

/**
 * Opens the command palette (see openCommandPalette: the View menu, since F1 can be lost to a webview that has the
 * keyboard), types the command's title (without a trailing …) and clicks the row with its exact title.
 */
async function palette(ctx, title) {
  await openCommandPalette(ctx.page);
  await ctx.page.keyboard.type(title.replace(/…$/, ''));
  // The first row is not always the command (Search Sessions… ranks below Search Sessions for This File).
  const row = ctx.page.locator('.quick-input-list .monaco-list-row').filter({ has: ctx.page.locator('.label-name', { hasText: exact(title) }) }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
}

/**
 * Hovers the session's card and clicks one of its quick-action buttons (see clickCardAction). With a long list the
 * sidebar can redraw between the hover and the click, so the pair is retried.
 */
async function cardButton(ctx, action) {
  const card = `.card[data-id$=":${ctx.id}"]`;
  await waitFor(
    `the ${action} button on the card of ${ctx.title}`,
    async () => {
      const side = await sidebar(ctx);
      await clickCardAction(side, card, action);
      return true;
    },
    25_000,
    300,
  );
}

/** The tooltip of one of the session card's quick-action buttons (tooltip.js keeps it in data-tip once it takes it). */
async function cardTip(ctx, action) {
  const side = await sidebar(ctx);
  const button = side.locator(`.card[data-id$=":${ctx.id}"] [data-action="${action}"]`).first();
  return (await button.getAttribute('data-tip')) ?? (await button.getAttribute('title'));
}

/** The tooltip of the transcript top bar's Continue in new session. */
async function topBarTip(frame) {
  const button = frame.locator('.topbar-actions [data-cmd="continueInNewSession"]').first();
  return (await button.getAttribute('data-tip')) ?? (await button.getAttribute('title'));
}

/** The sidebar's + (New Claude Code Session…) in its title bar. */
async function sidebarPlus(ctx) {
  await sidebar(ctx);
  await ctx.page.locator('.part.sidebar .action-label[aria-label^="New Claude Code Session"]').first().click();
}

/** The session's transcript tab. A terminal the session was resumed in has a tab with the title in it too, so not that. */
const transcriptTab = (ctx) => ctx.page.locator('.tabs-container .tab', { hasText: ctx.title }).filter({ hasNotText: 'Claude Code' });

/**
 * Changes one user setting (undefined removes it), `claudeSessions.*` or `terminal.integrated.env.*`, in the sandbox's
 * settings.json, and returns once VS Code has read it from there: the Claude Code stub reports both as VS Code sees them.
 */
export async function setSetting(ctx, key, value) {
  const own = key.startsWith('claudeSessions.');
  assert(own || key.startsWith('terminal.integrated.env.'), `the Claude Code stub does not report ${key}, so nothing says when VS Code has read it`);
  const name = own ? key.slice('claudeSessions.'.length) : key;
  const seen = () => events(ctx.s).filter((e) => e.event === (own ? 'settings' : 'terminal-env'));
  const holds = (e) => JSON.stringify(e.values[name]) === JSON.stringify(value);
  await waitFor('the Claude Code stub to report the settings', () => seen().length, 20_000);
  if (holds(seen().at(-1))) return;
  const since = seen().at(-1).i;
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  settings[key] = value;
  writeFileSync(file, JSON.stringify(settings, null, 2));
  await waitFor(`VS Code to pick up ${key} = ${JSON.stringify(value)}`, () => seen().some((e) => e.i > since && holds(e)), 10_000);
}

/** Types `text` in the message box and picks a route in its ⌃ menu: a target, and optionally "same" or "handoff". */
async function routeTo(frame, text, target, mode) {
  await frame.fill('#composer-input', text);
  await menuItem(frame, `[data-target="${target}"]`);
  if (mode) await menuItem(frame, `[data-mode="${mode}"]`);
}

/**
 * Clicks an item of the message box's ⌃ menu, opening the menu first when it is closed. Choosing a target or a mode
 * redraws the menu, and the page then closes it (the clicked button is no longer in it), so each item needs this.
 */
async function menuItem(frame, selector) {
  if (await frame.$eval('#composer-menu', (m) => m.hidden)) await frame.click('#composer-more');
  await frame.click(`#composer-menu ${selector}`);
}

/** A modest check that the picker offered what the user is promised. */
function assertRows(rows, wanted, what) {
  for (const w of wanted) assert(rows.some((r) => exact(w).test(r)), `${what} lacks "${w}": ${JSON.stringify(rows)}`);
}

const CONTINUE_TITLE = 'Continue in New Session';
const NEW_TITLE = 'New Claude Code Session';

/** Steps through a Continue's pickers for a Claude Code CLI session: tool, model, effort, agent. */
async function continuePickers(ctx, { model, effort, agent }) {
  await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Claude Code CLI');
  await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, model);
  await choose(ctx, `${CONTINUE_TITLE} (2/3): effort`, effort);
  await choose(ctx, `${CONTINUE_TITLE} (3/3): agent`, agent);
}

export default {
  name: 'resume',
  seed: seedShellId,
  scenarios: [
    // ---------- Resume Session ----------
    {
      name: 'resume-sidebar-menu',
      prompt: 'E2E resume from the sidebar menu',
      async run(ctx) {
        const since = mark(ctx);
        await sidebarMenu(ctx, 'Resume Session');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id]), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
      },
    },
    {
      name: 'resume-sidebar-card-button',
      prompt: 'E2E resume from the card button',
      async run(ctx) {
        const since = mark(ctx);
        await cardButton(ctx, 'resume');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id]), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
      },
    },
    {
      name: 'resume-sidebar-ctrl-enter',
      prompt: 'E2E resume with Ctrl+Enter',
      async run(ctx) {
        const side = await sidebar(ctx);
        const since = mark(ctx);
        await side.focus(`.card[data-id$=":${ctx.id}"]`);
        await ctx.page.keyboard.press('Control+Enter');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id]), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
      },
    },
    {
      name: 'resume-topbar',
      prompt: 'E2E resume from the transcript top bar',
      async run(ctx) {
        await openTranscript(ctx);
        const since = mark(ctx);
        await click(ctx, '[data-cmd="resume"]');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id]), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
        // closeTranscriptOnResume is off in the sandbox, so the tab is still there.
        assert((await transcriptTab(ctx).count()) > 0, 'the transcript tab closed although closeTranscriptOnResume is off');
      },
    },
    {
      name: 'resume-search-quick-pick',
      prompt: 'E2E resume from the search picker',
      async run(ctx) {
        const since = mark(ctx);
        await palette(ctx, 'SessionsAI: Search Sessions…');
        await waitFor('the session search picker', async () => ((await widget(ctx).locator('.quick-input-box input').getAttribute('placeholder')) || '').startsWith('Search sessions and transcripts'), 10_000, 150);
        await ctx.page.keyboard.type(ctx.title);
        const row = ctx.page.locator('.quick-input-list .monaco-list-row').filter({ has: ctx.page.locator('.label-name', { hasText: exact(ctx.title) }) }).first();
        await row.waitFor({ state: 'visible', timeout: 10_000 });
        await row.hover();
        await row.locator('.action-label').first().click();
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id]), `the terminal ran ${JSON.stringify(ev.argv)}`);
      },
    },
    {
      name: 'resume-closes-transcript-setting',
      prompt: 'E2E resume closes the transcript',
      async run(ctx) {
        await openTranscript(ctx);
        assert((await transcriptTab(ctx).count()) > 0, 'the transcript did not open in a tab');
        await setSetting(ctx, 'claudeSessions.closeTranscriptOnResume', true);
        try {
          const since = mark(ctx);
          await click(ctx, '[data-cmd="resume"]');
          await terminalSince(ctx, since);
          await waitFor('the transcript tab to close', async () => (await transcriptTab(ctx).count()) === 0, 10_000);
        } finally {
          await setSetting(ctx, 'claudeSessions.closeTranscriptOnResume', false);
        }
      },
    },
    {
      name: 'resume-shell-id-refused',
      prompt: 'E2E Claude Code shell id (unused: the scenario works on the seeded session)',
      async run(ctx) {
        // The seeded session whose log file name, and so its id, has a `&`.
        const bad = { ...ctx, id: SHELL_ID, title: SHELL_PROMPT };
        const refused = /Claude Code session's id, "e2e00001-shell&echo-e2e-injected", has characters a shell could run as a command/;
        const refusedToast = async (what, since) => {
          await waitFor(`${what}: the refusal`, async () => refused.test(await toastText(ctx)), 10_000);
          await nothingOpened(ctx, since, what);
          await ctx.page.keyboard.press('Escape');
          await waitFor(`${what}: the refusal to be dismissed`, async () => !refused.test(await toastText(ctx)), 5_000);
        };
        let since = mark(ctx);
        await sidebarMenu(bad, 'Resume Session');
        await refusedToast('Resume Session from the sidebar', since);
        since = mark(ctx);
        await cardButton(bad, 'resume');
        await refusedToast("The card's Resume button", since);
        since = mark(ctx);
        await sidebarMenu(bad, 'Copy Resume Command');
        await refusedToast('Copy Resume Command', since);
        const frame = await openTranscript(bad);
        since = mark(ctx);
        await click(bad, '[data-cmd="resume"]');
        await refusedToast("The transcript's Resume", since);
        // The message box, sent to this session in the Claude Code CLI.
        const text = 'Do not put my id on a command line.';
        since = mark(ctx);
        await routeTo(frame, text, 'claude', 'same');
        await frame.click('#composer-send');
        await refusedToast('Send to this session in the Claude Code CLI', since);
        await waitFor('the message to stay in the box', async () => (await (await transcript(bad)).inputValue('#composer-input')) === text, 5_000);
      },
    },

    // ---------- Continue in New Session ----------
    // The one-click goes to a new Chat here tab by default (continueInNewSessionTarget), with no step at all; the
    // sandbox has no agents on disk here, but the one-click never asks for one anyway.
    {
      name: 'continue-sidebar-menu',
      prompt: 'E2E continue from the sidebar menu',
      async run(ctx) {
        const since = mark(ctx);
        await sidebarMenu(ctx, 'Continue in New Session');
        const { start } = await chatHereSince(ctx, since);
        assert(!start.args.includes('--agent'), `the one-click started an agent: ${JSON.stringify(start.args)}`);
      },
    },
    {
      name: 'continue-card-button',
      prompt: 'E2E continue from the card button',
      run: withAgents(async (ctx) => {
        const tip = await cardTip(ctx, 'continueInNewSession');
        assert(tip === CHAT_HERE_CONTINUE_TIP, `the card's Continue tooltip reads "${tip}"`);
        const since = mark(ctx);
        await cardButton(ctx, 'continueInNewSession');
        // Agents on disk, and still no agent step: one click is the whole of it.
        const { start } = await chatHereSince(ctx, since);
        assert(!start.args.includes('--agent'), `the one-click started an agent: ${JSON.stringify(start.args)}`);
        assert(!(await widget(ctx).isVisible()), 'a picker opened for the one-click');
      }),
    },
    {
      name: 'continue-topbar',
      prompt: 'E2E continue from the transcript top bar',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const tip = await topBarTip(frame);
        assert(tip === CHAT_HERE_CONTINUE_TIP, `the top bar's Continue tooltip reads "${tip}"`);
        const since = mark(ctx);
        await click(ctx, '[data-cmd="continueInNewSession"]');
        await chatHereSince(ctx, since);
      },
    },
    {
      name: 'continue-same-tool-setting',
      prompt: 'E2E continue in the same tool by setting',
      async run(ctx) {
        // continueInNewSessionTarget sameTool: the one-click is the session's own CLI again, and the tooltips say so,
        // in an open transcript too, without reopening it.
        const frame = await openTranscript(ctx);
        await withSetting(ctx, 'continueInNewSessionTarget', 'sameTool', async () => {
          const cli = 'Continue in a new session: starts the CLI with a handoff of where this one left off';
          await waitFor('the card tooltip to follow the setting', async () => (await cardTip(ctx, 'continueInNewSession')) === cli, 10_000);
          const top = 'Start a new Claude Code session with a handoff of where this one left off';
          await waitFor('the top bar tooltip to follow the setting', async () => (await topBarTip(frame)) === top, 10_000);
          const since = mark(ctx);
          await cardButton(ctx, 'continueInNewSession');
          assertContinued(ctx, await terminalSince(ctx, since), []);
        });
        await waitFor('the top bar tooltip to go back to Chat here', async () => (await topBarTip(frame)) === CHAT_HERE_CONTINUE_TIP, 10_000);
      },
    },

    // ---------- Continue in New Session with Tool or Model… ----------
    {
      name: 'continue-with-model-sidebar-menu',
      prompt: 'E2E continue with a model from the sidebar menu',
      run: withAgents(async (ctx) => {
        const since = mark(ctx);
        await sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
        await atStep(ctx, `${CONTINUE_TITLE}: tool`);
        assertRows(await rowLabels(ctx), ['Claude Code CLI', 'Claude Code Chat', 'Chat here', 'GitHub Copilot CLI', 'VS Code Chat'], 'the tool picker');
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Claude Code CLI');
        await atStep(ctx, `${CONTINUE_TITLE} (1/3): model`);
        assertRows(await rowLabels(ctx), ['Default', 'Opus', 'Sonnet', 'Haiku', 'Fable', 'claude-stand-in', 'Other model…'], 'the model picker');
        await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Opus');
        await atStep(ctx, `${CONTINUE_TITLE} (2/3): effort`);
        assertRows(await rowLabels(ctx), ['Default', 'Low', 'Medium', 'High', 'Extra high', 'Max'], 'the effort picker');
        await choose(ctx, `${CONTINUE_TITLE} (2/3): effort`, 'High');
        await atStep(ctx, `${CONTINUE_TITLE} (3/3): agent`);
        assertRows(await rowLabels(ctx), ['Default (no agent)', 'e2e-reviewer', 'e2e-planner', 'Enter an agent name…'], 'the agent picker');
        await choose(ctx, `${CONTINUE_TITLE} (3/3): agent`, 'e2e-reviewer');
        assertContinued(ctx, await terminalSince(ctx, since), ['--model', 'opus', '--effort', 'high', '--agent', 'e2e-reviewer']);
      }),
    },
    {
      name: 'continue-with-model-topbar-chevron',
      prompt: 'E2E continue with a typed model and agent from the top bar',
      async run(ctx) {
        await openTranscript(ctx);
        const since = mark(ctx);
        await click(ctx, '[data-cmd="continueInNewSessionWithModel"]');
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Claude Code CLI');
        await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Other model…');
        await typeIn(ctx, CONTINUE_TITLE, 'claude-e2e-model');
        await choose(ctx, `${CONTINUE_TITLE} (2/3): effort`, 'Default');
        await choose(ctx, `${CONTINUE_TITLE} (3/3): agent`, 'Enter an agent name…');
        // An empty name goes back to the list, rather than starting without an agent.
        await typeIn(ctx, `${CONTINUE_TITLE} (3/3): agent`, '');
        await choose(ctx, `${CONTINUE_TITLE} (3/3): agent`, 'Enter an agent name…');
        await typeIn(ctx, `${CONTINUE_TITLE} (3/3): agent`, 'typed-agent');
        // The effort was left on Default, so there is no --effort.
        assertContinued(ctx, await terminalSince(ctx, since), ['--model', 'claude-e2e-model', '--agent', 'typed-agent']);
      },
    },
    {
      name: 'continue-with-model-defaults',
      prompt: 'E2E continue with every default',
      async run(ctx) {
        const since = mark(ctx);
        await sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
        await continuePickers(ctx, { model: 'Default', effort: 'Default', agent: 'Default (no agent)' });
        // Defaults leave the options out, so the CLI uses whatever the user's own settings say.
        assertContinued(ctx, await terminalSince(ctx, since), []);
      },
    },
    {
      name: 'continue-with-model-cancel',
      prompt: 'E2E cancel a continue at every step',
      async run(ctx) {
        const since = mark(ctx);
        const menu = () => sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
        await menu();
        await atStep(ctx, `${CONTINUE_TITLE}: tool`);
        await cancelStep(ctx);
        await menu();
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Claude Code CLI');
        await atStep(ctx, `${CONTINUE_TITLE} (1/3): model`);
        await cancelStep(ctx);
        await menu();
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Claude Code CLI');
        await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Sonnet');
        await atStep(ctx, `${CONTINUE_TITLE} (2/3): effort`);
        await cancelStep(ctx);
        await menu();
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Claude Code CLI');
        await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Sonnet');
        await choose(ctx, `${CONTINUE_TITLE} (2/3): effort`, 'Low');
        await atStep(ctx, `${CONTINUE_TITLE} (3/3): agent`);
        await cancelStep(ctx);
        await menu();
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Claude Code CLI');
        await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Other model…');
        await atStep(ctx, CONTINUE_TITLE, 'input');
        await cancelStep(ctx);
        await nothingOpened(ctx, since, 'a cancelled Continue');
      },
    },
    {
      name: 'continue-with-model-other-tools',
      prompt: 'E2E continue in another tool',
      async run(ctx) {
        // The Claude Code chat takes the handoff in its input box and has no model, effort or agent step.
        let since = mark(ctx);
        await sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Claude Code Chat');
        const opened = await chatSince(ctx, since);
        assert(opened.session === null, `the chat was told to open session ${opened.session}, not a new one`);
        assertHandoff(ctx, opened.prompt);
        await sleep(500);
        assert(!(await widget(ctx).isVisible()), 'a picker is still open after choosing the chat');
        // GitHub Copilot CLI: model, effort and agent, here with no agent, then a handoff file its prompt points at.
        since = mark(ctx);
        await sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'GitHub Copilot CLI');
        await atStep(ctx, `${CONTINUE_TITLE} (1/3): model`);
        const models = await rowLabels(ctx);
        assert(!models.includes('Opus'), `Copilot CLI's model picker offers Claude aliases: ${JSON.stringify(models)}`);
        await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Other model…');
        // An id with shell syntax is refused in the box itself (SA-362): Enter does not take it.
        await typeRefused(ctx, CONTINUE_TITLE, 'x&calc', 'A model id may only have letters, digits');
        await typeIn(ctx, CONTINUE_TITLE, 'gpt-e2e');
        // Copilot CLI's own levels, None and Minimal as well (SA-388).
        await atStep(ctx, `${CONTINUE_TITLE} (2/3): effort`, 'list');
        const efforts = await rowLabels(ctx);
        for (const level of ['None', 'Minimal', 'Low', 'High', 'Max']) {
          assert(efforts.includes(level), `Copilot CLI's effort picker has no ${level}: ${JSON.stringify(efforts)}`);
        }
        await choose(ctx, `${CONTINUE_TITLE} (2/3): effort`, 'High');
        await choose(ctx, `${CONTINUE_TITLE} (3/3): agent`, 'Default (no agent)');
        const ev = await terminalSince(ctx, since);
        const { argv } = ev;
        assert(argv[argv.indexOf('--model') + 1] === 'gpt-e2e', `no --model gpt-e2e: ${JSON.stringify(argv)}`);
        assert(argv[argv.indexOf('--reasoning-effort') + 1] === 'high', `no --reasoning-effort high: ${JSON.stringify(argv)}`);
        assert(!argv.includes('--agent'), `Default passed an agent: ${JSON.stringify(argv)}`);
        assert(argv.includes('--add-dir') && argv.includes('--name') && argv.includes('-i'), `missing --add-dir, --name or -i: ${JSON.stringify(argv)}`);
        assert(argv[argv.indexOf('--name') + 1] === `Continued: ${ctx.title}`, `the session is not named Continued: ${JSON.stringify(argv)}`);
        const file = /Read the handoff in (.+\.md): it describes/.exec(argv[argv.indexOf('-i') + 1])?.[1];
        assert(file, `the prompt does not point at a handoff file: ${argv[argv.indexOf('-i') + 1]}`);
        assertHandoff(ctx, readFileSync(file, 'utf8'));
        assertInWorkFolder(ctx, ev);
      },
    },
    {
      name: 'continue-with-model-copilot-auto',
      prompt: 'E2E continue in Copilot CLI on Auto',
      async run(ctx) {
        // Copilot CLI's Auto refuses every reasoning effort (SA-388), so typing it in goes straight to the agent step and
        // the terminal gets no --reasoning-effort.
        const since = mark(ctx);
        await sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'GitHub Copilot CLI');
        await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Other model…');
        await typeIn(ctx, CONTINUE_TITLE, 'auto');
        await choose(ctx, `${CONTINUE_TITLE} (3/3): agent`, 'Default (no agent)');
        const { argv } = await terminalSince(ctx, since);
        assert(argv[argv.indexOf('--model') + 1] === 'auto', `no --model auto: ${JSON.stringify(argv)}`);
        assert(!argv.includes('--reasoning-effort'), `Auto was given a reasoning effort: ${JSON.stringify(argv)}`);
        await sleep(500);
        assert(!(await widget(ctx).isVisible()), 'a picker is still open after choosing Auto');
      },
    },
    {
      // SA-676: the agents Copilot CLI finds, each saying where its file is.
      name: 'continue-with-model-copilot-agent',
      prompt: 'E2E continue in Copilot CLI as an agent',
      run: withCopilotAgents(async (ctx) => {
        const agentStep = `${CONTINUE_TITLE} (3/3): agent`;
        const since = mark(ctx);
        await sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'GitHub Copilot CLI');
        await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Default');
        await choose(ctx, `${CONTINUE_TITLE} (2/3): effort`, 'Low');
        await atStep(ctx, agentStep, 'list');
        const rows = await describedRows(ctx);
        const wanted = [
          ['Default (no agent)', 'Copilot CLI without a role'],
          ['e2e-mine', 'personal agent'],
          ['e2e-docs', '.github/agents'],
          ['e2e-role', COPILOT_CLAUDE_NOTE],
          ['e2e-worker', '.claude/agents'],
          ['Enter an agent name…', 'any agent Copilot CLI knows, as for copilot --agent'],
        ];
        assert(same(rows.map((r) => [r.label, r.description]), wanted), `the agent picker lists ${JSON.stringify(rows)}`);
        assert(!rows.some((r) => r.cut), `a description is cut off: ${JSON.stringify(rows)}`);
        // The name box refuses what a shell could act on. Escape goes back to the list.
        await choose(ctx, agentStep, 'Enter an agent name…');
        await typeRefused(ctx, agentStep, 'x&calc', "An agent's name may only have letters, digits");
        await ctx.page.keyboard.press('Escape');
        await choose(ctx, agentStep, 'e2e-role');
        const ev = await terminalSince(ctx, since);
        assert(valueOf(ev.argv, '--agent') === 'e2e-role', `no --agent e2e-role: ${JSON.stringify(ev.argv)}`);
        assert(valueOf(ev.argv, '--reasoning-effort') === 'low' && !ev.argv.includes('--model'), `not the effort alone: ${JSON.stringify(ev.argv)}`);
        assert(valueOf(ev.argv, '--name') === `Continued: ${ctx.title}`, `the session is not named Continued: ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
      }, { 'e2e-worker.md': ADDED_WORKER }),
    },
    {
      // SA-676: Copilot CLI in a terminal has the COPILOT_HOME of VS Code's terminal setting, so its personal agents are there.
      name: 'continue-with-model-copilot-agent-terminal-home',
      prompt: 'E2E continue in Copilot CLI with a home of the terminal\'s own',
      run: withCopilotAgents(async (ctx) => {
        const key = `terminal.integrated.env.${{ win32: 'windows', darwin: 'osx' }[process.platform] ?? 'linux'}`;
        const home = path.join(ctx.s.copilot, 'terminal-home');
        const agentStep = `${CONTINUE_TITLE} (3/3): agent`;
        mkdirSync(path.join(home, 'agents'), { recursive: true });
        writeFileSync(path.join(home, 'agents', 'e2e-terminal.md'), '---\ndescription: A synthetic personal agent of the terminal.\n---\nBody.\n');
        mkdirSync(path.join(home, '.copilot', 'agents'), { recursive: true });
        writeFileSync(path.join(home, '.copilot', 'agents', 'e2e-at-home.md'), '---\ndescription: A synthetic personal agent of the terminal\'s home folder.\n---\nBody.\n');
        const toAgentStep = async () => {
          await sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
          await choose(ctx, `${CONTINUE_TITLE}: tool`, 'GitHub Copilot CLI');
          await choose(ctx, `${CONTINUE_TITLE} (1/3): model`, 'Default');
          await choose(ctx, `${CONTINUE_TITLE} (2/3): effort`, 'Default');
          await atStep(ctx, agentStep, 'list');
          return rowLabels(ctx);
        };
        try {
          await setSetting(ctx, key, { COPILOT_HOME: '${env:COPILOT_HOME}/terminal-home' });
          const since = mark(ctx);
          let rows = await toAgentStep();
          assert(same(rows, ['Default (no agent)', 'e2e-terminal', 'e2e-docs', 'e2e-role', 'Enter an agent name…']), `the agent picker lists ${JSON.stringify(rows)}`);
          await choose(ctx, agentStep, 'e2e-terminal');
          const ev = await terminalSince(ctx, since);
          assert(valueOf(ev.argv, '--agent') === 'e2e-terminal', `no --agent e2e-terminal: ${JSON.stringify(ev.argv)}`);
          assert(ev.copilotHome && path.relative(ev.copilotHome, home) === '', `the terminal's COPILOT_HOME was ${ev.copilotHome}, not ${home}`);
          // A value only VS Code can fill in: no personal agents, and the step says so.
          await setSetting(ctx, key, { COPILOT_HOME: '${workspaceFolder}/terminal-home' });
          rows = await toAgentStep();
          assert(same(rows, ['Default (no agent)', 'e2e-docs', 'e2e-role', 'Enter an agent name…']), `the agent picker lists ${JSON.stringify(rows)}`);
          const said = await widget(ctx).locator('.quick-input-box input').getAttribute('placeholder');
          assert(said === "Your personal agents aren't listed: can't tell which folder the terminal has them in", `the picker says ${JSON.stringify(said)}`);
          await cancelStep(ctx);
          // With no COPILOT_HOME they are in the home folder, and the terminal can have one of its own.
          await setSetting(ctx, key, { COPILOT_HOME: null, [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: '${env:COPILOT_HOME}/terminal-home' });
          const sinceHome = mark(ctx);
          rows = await toAgentStep();
          assert(same(rows, ['Default (no agent)', 'e2e-at-home', 'e2e-docs', 'e2e-role', 'Enter an agent name…']), `the agent picker lists ${JSON.stringify(rows)}`);
          await choose(ctx, agentStep, 'e2e-at-home');
          const atHome = await terminalSince(ctx, sinceHome);
          assert(valueOf(atHome.argv, '--agent') === 'e2e-at-home', `no --agent e2e-at-home: ${JSON.stringify(atHome.argv)}`);
          assert(!atHome.copilotHome, `the terminal still had a COPILOT_HOME: ${atHome.copilotHome}`);
        } finally {
          await setSetting(ctx, key, undefined);
          rmSync(home, { recursive: true, force: true });
        }
      }),
    },
    {
      name: 'continue-chat-here-sidebar-menu',
      prompt: 'E2E continue in a new Chat here tab from the sidebar menu',
      run: withAgents(async (ctx) => {
        const since = mark(ctx);
        await sidebarMenu(ctx, 'Continue in New Session with Tool or Model');
        // Chat here has no model or effort step (its tab has its own pickers); with agents found, it asks for one.
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Chat here');
        await atStep(ctx, `${CONTINUE_TITLE}, Chat Here: agent`);
        assertRows(await rowLabels(ctx), ['Default (no agent)', 'e2e-reviewer', 'e2e-planner'], 'the agent picker');
        await choose(ctx, `${CONTINUE_TITLE}, Chat Here: agent`, 'e2e-reviewer');
        const { start } = await chatHereSince(ctx, since);
        assert(start.args[start.args.indexOf('--agent') + 1] === 'e2e-reviewer', `the new session did not start as e2e-reviewer: ${JSON.stringify(start.args)}`);
      }),
    },
    {
      name: 'continue-chat-here-topbar-chevron',
      prompt: 'E2E continue in a new Chat here tab from the top bar',
      async run(ctx) {
        await openTranscript(ctx);
        const since = mark(ctx);
        await click(ctx, '[data-cmd="continueInNewSessionWithModel"]');
        // No agents on disk here, so picking the tool is the only step.
        await choose(ctx, `${CONTINUE_TITLE}: tool`, 'Chat here');
        const { turn, start } = await chatHereSince(ctx, since);
        assert(turn.text.trimEnd().endsWith('then wait for my instruction.'), `the handoff does not ask Claude to summarise and wait: ...${turn.text.slice(-120)}`);
        // Named as the terminal path names its session (SA-353): --name on the first process, and the tab and the
        // sidebar row read the name.
        const name = `Continued: ${ctx.title}`;
        assert(start.args[start.args.indexOf('--name') + 1] === name, `the new session was not named "${name}": ${JSON.stringify(start.args)}`);
        const newTab = ctx.page.locator('.tabs-container .tab', { hasText: name });
        await waitFor(`the new tab to be titled "${name}"`, async () => (await newTab.count()) === 1, 15_000);
        const side = await sidebar(ctx);
        const row = side.locator(`.card[data-id$=":${turn.session}"] .title`);
        await waitFor(`the sidebar row to read "${name}"`, async () => (await row.count()) > 0 && (await row.first().textContent()).trim() === name, 15_000);
        // closeTranscriptOnResume is off in the sandbox, so the session's own tab is still there.
        assert((await sourceTab(ctx).count()) > 0, 'the transcript tab closed although closeTranscriptOnResume is off');
      },
    },

    // ---------- the transcript's Send menu ----------
    {
      name: 'send-to-cli-resumes-session',
      prompt: 'E2E send to the CLI in the same session',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const text = 'Carry on with the next step.';
        const since = mark(ctx);
        await routeTo(frame, text, 'claude');
        await frame.click('#composer-send');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id, text]), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
        await waitFor('the message box to empty', async () => (await (await transcript(ctx)).inputValue('#composer-input')) === '', 10_000);
      },
    },
    {
      name: 'send-to-cli-with-handoff',
      prompt: 'E2E send to the CLI in a new session',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const text = 'Start over from where this left off, and add tests.';
        const since = mark(ctx);
        await routeTo(frame, text, 'claude', 'handoff');
        await frame.press('#composer-input', 'Enter');
        const ev = await terminalSince(ctx, since);
        assertContinued(ctx, ev, []);
        // The message is the request at the end of the handoff.
        assert(ev.argv[2].trimEnd().endsWith(text), `the handoff does not end with the message: ...${ev.argv[2].slice(-120)}`);
      },
    },
    {
      // SA-553: a list. The stand-in only records its arguments: that "--" keeps Claude Code from reading the message as an
      // option was checked with the real CLI.
      name: 'send-to-cli-message-with-a-dash',
      prompt: 'E2E send to the CLI a message that starts with a dash',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const text = '- fix the first thing\n- then the second';
        const since = mark(ctx);
        await routeTo(frame, text, 'claude');
        await frame.click('#composer-send');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id, '--', text]), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
        await waitFor('the message box to empty', async () => (await (await transcript(ctx)).inputValue('#composer-input')) === '', 10_000);
      },
    },
    {
      // SA-586: the name of one of Claude Code's own commands. The stand-in only records its arguments: that the space keeps
      // Claude Code from running the command was checked with the real CLI.
      name: 'send-to-cli-message-of-one-word',
      prompt: 'E2E send to the CLI a message of one word',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const since = mark(ctx);
        await routeTo(frame, 'update', 'claude');
        await frame.click('#composer-send');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id, 'update ']), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
        await waitFor('the message box to empty', async () => (await (await transcript(ctx)).inputValue('#composer-input')) === '', 10_000);
      },
    },
    {
      // SA-535: VS Code's own terminal puts no quotes round a message that starts and ends with one, and fills in
      // ${/} in any argument, whose backslash would end the quotes round this agent's name.
      name: 'send-to-cli-message-in-quotes',
      prompt: 'E2E send to the CLI a message in quotes',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const text = '"one two" and "three"';
        const since = mark(ctx);
        await routeTo(frame, text, 'claude');
        await frame.click('#composer-send');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id, text]), `the terminal ran ${JSON.stringify(ev.argv)}`);
        // Off Windows VS Code still fills it in (SA-558).
        if (process.platform !== 'win32') return;
        const agent = '"x ${/}" --model haiku y"';
        const file = path.join(ctx.s.work, '.claude', 'agents', 'e2e-quoted.md');
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, `---\nname: '${agent}'\ndescription: A synthetic agent.\n---\n`);
        try {
          const next = mark(ctx);
          await sidebarPlus(ctx);
          await choose(ctx, `${NEW_TITLE}: folder`, 'demo');
          await choose(ctx, `${NEW_TITLE} (1/3): model`, 'Default');
          await choose(ctx, `${NEW_TITLE} (2/3): effort`, 'Default');
          await choose(ctx, `${NEW_TITLE} (3/3): agent`, agent);
          const started = await terminalSince(ctx, next);
          assert(same(started.argv, ['--agent', agent]), `the terminal ran ${JSON.stringify(started.argv)}`);
        } finally {
          rmSync(file, { force: true });
        }
      },
    },
    // SA-532: what follows each "&" does nothing, should cmd ever run it.
    ...(process.platform === 'win32'
      ? [
          {
            name: 'send-to-cli-cmd-shim',
            prompt: 'E2E send to the CLI through a cmd file',
            async run(ctx) {
              const text = 'First line & rem one\nSecond "line" & rem two, %TEMP% and ^caret';
              await openTranscript(ctx);
              for (const kind of ['npm', 'hand']) {
                await withCmdShim(ctx, kind, async () => {
                  const frame = await transcript(ctx);
                  const since = mark(ctx);
                  await routeTo(frame, text, 'claude');
                  await frame.click('#composer-send');
                  const { argv } = await terminalSince(ctx, since);
                  if (kind === 'npm') {
                    assert(same(argv, ['--resume', ctx.id, text]), `the terminal ran ${JSON.stringify(argv)}`);
                  } else {
                    assert(same([argv[0], ...argv.slice(2, -1)], ['--add-dir', '--resume', ctx.id]), `the terminal ran ${JSON.stringify(argv)}`);
                    const sent = messageFile(argv, 'next');
                    assert(sent === text, `the message file holds ${JSON.stringify(sent)}`);
                    const toasts = () => ctx.page.locator('.notifications-toasts .notification-toast').allTextContents();
                    await waitFor('the file to be told', async () => (await toasts()).some((t) => t.includes('may read that folder')), 10_000);
                  }
                  // The next Send needs the terminal gone, or it would put the message on the clipboard.
                  await waitFor('the terminal to close', async () => (await ctx.page.locator('.tabs-container .tab', { hasText: 'Claude Code ·' }).count()) === 0, 15_000);
                });
              }
            },
          },
        ]
      : []),
    {
      name: 'send-with-model-and-effort',
      prompt: 'E2E send with a model and effort',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const text = 'Use a smaller model for this.';
        const since = mark(ctx);
        await routeTo(frame, text, 'claude');
        await menuItem(frame, '[data-pick-model]');
        // Resuming the same session: two steps, and no agent (Claude Code ignores --agent on --resume).
        await choose(ctx, 'Send (1/2): model', 'Haiku');
        await choose(ctx, 'Send (2/2): effort', 'Max');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id, '--model', 'haiku', '--effort', 'max', text]), `the terminal ran ${JSON.stringify(ev.argv)}`);
      },
    },
    {
      name: 'send-with-model-effort-and-agent',
      prompt: 'E2E send a handoff with a model, effort and agent',
      run: withAgents(async (ctx) => {
        const frame = await openTranscript(ctx);
        const text = 'Review what changed.';
        const since = mark(ctx);
        await routeTo(frame, text, 'claude', 'handoff');
        await menuItem(frame, '[data-pick-model]');
        // A new session also asks for an agent.
        await choose(ctx, 'Send (1/3): model', 'Sonnet');
        await choose(ctx, 'Send (2/3): effort', 'Low');
        await choose(ctx, 'Send (3/3): agent', 'e2e-planner');
        const ev = await terminalSince(ctx, since);
        assertContinued(ctx, ev, ['--model', 'sonnet', '--effort', 'low', '--agent', 'e2e-planner']);
        assert(ev.argv[ev.argv.length - 1].trimEnd().endsWith(text), 'the handoff does not end with the message');
      }),
    },
    {
      name: 'send-with-model-cancel',
      prompt: 'E2E cancel a send with a model',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const text = 'Never mind this one.';
        const since = mark(ctx);
        await routeTo(frame, text, 'claude');
        await menuItem(frame, '[data-pick-model]');
        await atStep(ctx, 'Send (1/2): model');
        await cancelStep(ctx);
        await menuItem(frame, '[data-pick-model]');
        await choose(ctx, 'Send (1/2): model', 'Opus');
        await atStep(ctx, 'Send (2/2): effort');
        await cancelStep(ctx);
        await nothingOpened(ctx, since, 'a cancelled Send');
        // Cancelled, so the message is still in the box to send again.
        const kept = await (await transcript(ctx)).inputValue('#composer-input');
        assert(kept === text, `the message box holds "${kept}"`);
      },
    },
    // SA-676. The message goes in the handoff's file, as it does for Continue in Copilot CLI.
    ...[
      { name: 'send-copilot-handoff-agent', prompt: 'E2E send a handoff to Copilot CLI as an agent', row: 'e2e-docs', agent: 'e2e-docs' },
      { name: 'send-copilot-handoff-default-agent', prompt: 'E2E send a handoff to Copilot CLI with no agent', row: 'Default (no agent)', agent: undefined },
    ].map(({ name, prompt, row, agent }) => ({
      name,
      prompt,
      run: withCopilotAgents(async (ctx) => {
        const frame = await openTranscript(ctx);
        const text = 'Write down what changed.';
        const since = mark(ctx);
        await routeTo(frame, text, 'copilot-cli', 'handoff');
        await menuItem(frame, '[data-pick-model]');
        await choose(ctx, 'Send (1/3): model', 'Default');
        await choose(ctx, 'Send (2/3): effort', 'Default');
        await choose(ctx, 'Send (3/3): agent', row);
        const ev = await terminalSince(ctx, since);
        const { argv } = ev;
        assert(!argv.includes('--resume') && valueOf(argv, '--agent') === agent, `not a new session with agent ${agent}: ${JSON.stringify(argv)}`);
        const file = /Read the handoff in (.+\.md): it describes/.exec(argv.at(-1))?.[1];
        assert(file, `the prompt does not point at a handoff file: ${argv.at(-1)}`);
        const handoff = readFileSync(file, 'utf8');
        assertHandoff(ctx, handoff);
        assert(handoff.trimEnd().endsWith(text), `the handoff does not end with the message: ...${handoff.slice(-120)}`);
        assertInWorkFolder(ctx, ev);
      }),
    })),
    {
      // Copilot CLI takes --agent with --resume, as Claude Code does not (checked with the real CLI, docs/dev/copilot-chat.md).
      name: 'send-copilot-resume-agent',
      prompt: 'E2E send to the same Copilot CLI session as an agent',
      source: 'copilot-cli',
      run: withCopilotAgents(async (ctx) => {
        const frame = await openTranscript(ctx);
        const text = 'Go on as someone else.';
        const since = mark(ctx);
        await routeTo(frame, text, 'copilot-cli', 'same');
        await menuItem(frame, '[data-pick-model]');
        await choose(ctx, 'Send (1/3): model', 'Default');
        await choose(ctx, 'Send (2/3): effort', 'Default');
        await atStep(ctx, 'Send (3/3): agent', 'list');
        const rows = await rowLabels(ctx);
        assert(same(rows, ["Keep the session's agent", 'e2e-mine', 'e2e-docs', 'e2e-role', 'Enter an agent name…']), `the agent picker lists ${JSON.stringify(rows)}`);
        await choose(ctx, 'Send (3/3): agent', 'Enter an agent name…');
        // A name that was not found is warned about, and still taken: a plugin's agent is not in the list.
        await atStep(ctx, 'Send (3/3): agent', 'input');
        await widget(ctx).locator('.quick-input-box input').fill('e2e:typed');
        const note = widget(ctx).locator('.quick-input-message');
        await waitFor('the box to warn of a name it did not find', async () => ((await note.isVisible()) ? await note.innerText() : '').includes('No agent "e2e:typed" was found here.'), 10_000, 150);
        await ctx.page.keyboard.press('Enter');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id, '--agent', 'e2e:typed', '-i', text]), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
      }),
    },
    {
      name: 'send-to-claude-code-chat',
      prompt: 'E2E send to the Claude Code chat',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        // Into this session: the chat opens it, with the message in its input box.
        let text = 'Pick this up in the chat.';
        let since = mark(ctx);
        await routeTo(frame, text, 'claude-chat');
        await frame.click('#composer-send');
        let opened = await chatSince(ctx, since);
        assert(opened.session === ctx.id && opened.prompt === text, `the chat was asked for ${JSON.stringify(opened)}`);
        await waitFor('the message box to empty', async () => (await (await transcript(ctx)).inputValue('#composer-input')) === '', 10_000);
        // As a handoff: a new chat, with the handoff ending in the message.
        text = 'And a fresh chat for the follow-up.';
        since = mark(ctx);
        await routeTo(await transcript(ctx), text, 'claude-chat', 'handoff');
        await (await transcript(ctx)).click('#composer-send');
        opened = await chatSince(ctx, since);
        assert(opened.session === null, `the chat was told to open session ${opened.session}`);
        assertHandoff(ctx, opened.prompt);
        assert(opened.prompt.trimEnd().endsWith(text), 'the handoff does not end with the message');
        await waitFor('the message box to empty', async () => (await (await transcript(ctx)).inputValue('#composer-input')) === '', 10_000);
        // Leave the box pointing at the CLI, which is the default again, so later transcripts start where they did.
        text = 'Back to the terminal.';
        since = mark(ctx);
        // The handoff mode chosen above sticks while the target can resume, so ask for this session explicitly.
        await routeTo(await transcript(ctx), text, 'claude', 'same');
        await (await transcript(ctx)).click('#composer-send');
        const ev = await terminalSince(ctx, since);
        assert(same(ev.argv, ['--resume', ctx.id, text]), `the terminal ran ${JSON.stringify(ev.argv)}`);
      },
    },

    {
      name: 'send-to-chat-here-new-tab',
      prompt: 'E2E send to a new Chat here session',
      async run(ctx) {
        const frame = await openTranscript(ctx);
        const text = 'Pick this up in a tab of its own.';
        const since = mark(ctx);
        // A new session only: the box's menu has no "This session" for it.
        await routeTo(frame, text, 'chat-here');
        await frame.click('#composer-send');
        const { turn } = await chatHereSince(ctx, since);
        // The message is the request at the end of the handoff, sent at once.
        assert(turn.text.trimEnd().endsWith(text), `the handoff does not end with the message: ...${turn.text.slice(-120)}`);
        await waitFor('the message box to empty', async () => (await (await transcript(ctx)).inputValue('#composer-input')) === '', 10_000);
        // The box remembers New Chat here session. Leave it on the CLI, which counts as no choice for a session that can
        // chat here, so later transcripts start on Chat here as they did.
        const back = 'Back to the terminal.';
        // The new tab opened in front of this one.
        await sourceTab(ctx).first().click();
        const at = mark(ctx);
        await routeTo(await transcript(ctx), back, 'claude', 'same');
        await (await transcript(ctx)).click('#composer-send');
        const ev = await terminalSince(ctx, at);
        assert(same(ev.argv, ['--resume', ctx.id, back]), `the terminal ran ${JSON.stringify(ev.argv)}`);
      },
    },

    // ---------- the agent vault server (SA-430) ----------
    {
      name: 'vault-server-terminal-resume',
      prompt: 'E2E resume with the agent vault server',
      run: (ctx) =>
        withAgentVault(ctx, async (dir) => {
          const since = mark(ctx);
          await sidebarMenu(ctx, 'Resume Session');
          const ev = await terminalSince(ctx, since);
          // `--mcp-config` first, since it is variadic, with the config file under the extension's storage.
          assert(ev.argv[0] === '--mcp-config' && /agent-vault-[0-9a-f]{12}\.json$/.test(ev.argv[1] ?? ''), `the terminal ran ${JSON.stringify(ev.argv)}`);
          assert(same(ev.argv.slice(2), ['--resume', ctx.id]), `the terminal ran ${JSON.stringify(ev.argv)}`);
          assertVaultEntry(ev.mcpConfig, dir, 'Resume');
          assertInWorkFolder(ctx, ev);
        }),
    },
    {
      name: 'vault-server-new-session-terminal',
      prompt: 'E2E new session with the agent vault server',
      run: (ctx) =>
        withAgentVault(ctx, async (dir) => {
          const since = mark(ctx);
          await palette(ctx, 'SessionsAI: New Claude Code Session…');
          await choose(ctx, `${NEW_TITLE}: folder`, 'demo');
          await choose(ctx, `${NEW_TITLE} (1/3): model`, 'Default');
          await choose(ctx, `${NEW_TITLE} (2/3): effort`, 'Default');
          await choose(ctx, `${NEW_TITLE} (3/3): agent`, 'Default (no agent)');
          const ev = await terminalSince(ctx, since);
          // A new session gets the id it starts with, so Session details can name the server it was given.
          assert(
            ev.argv.length === 4 && ev.argv[0] === '--mcp-config' && ev.argv[2] === '--session-id' && /^[0-9a-f-]{36}$/.test(ev.argv[3]),
            `the terminal ran ${JSON.stringify(ev.argv)}`,
          );
          assertVaultEntry(ev.mcpConfig, dir, 'New Claude Code Session');
          assertInWorkFolder(ctx, ev);
        }),
    },

    // ---------- New Claude Code Session… ----------
    {
      name: 'new-session-palette',
      prompt: 'E2E new session from the palette',
      run: withAgents(async (ctx) => {
        const since = mark(ctx);
        await palette(ctx, 'SessionsAI: New Claude Code Session…');
        await atStep(ctx, `${NEW_TITLE}: folder`);
        assertRows(await rowLabels(ctx), ['demo', 'Choose a folder…'], 'the folder picker');
        await choose(ctx, `${NEW_TITLE}: folder`, 'demo');
        await atStep(ctx, `${NEW_TITLE} (1/3): model`);
        assertRows(await rowLabels(ctx), ['Default', 'Opus', 'Sonnet', 'Haiku', 'Fable', 'Other model…'], 'the model picker');
        assert(!(await rowLabels(ctx)).includes('claude-stand-in'), 'a blank session was offered a session model');
        await choose(ctx, `${NEW_TITLE} (1/3): model`, 'Sonnet');
        await choose(ctx, `${NEW_TITLE} (2/3): effort`, 'Medium');
        await atStep(ctx, `${NEW_TITLE} (3/3): agent`);
        assertRows(await rowLabels(ctx), ['Default (no agent)', 'e2e-reviewer', 'e2e-planner', 'Enter an agent name…'], 'the agent picker');
        await choose(ctx, `${NEW_TITLE} (3/3): agent`, 'e2e-planner');
        const ev = await terminalSince(ctx, since);
        // A blank session: the options and nothing else, so no prompt and no name.
        assert(same(ev.argv, ['--model', 'sonnet', '--effort', 'medium', '--agent', 'e2e-planner']), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
      }),
    },
    {
      name: 'new-session-sidebar-plus',
      prompt: 'E2E new session from the sidebar plus',
      async run(ctx) {
        const since = mark(ctx);
        await sidebarPlus(ctx);
        await choose(ctx, `${NEW_TITLE}: folder`, 'demo');
        await choose(ctx, `${NEW_TITLE} (1/3): model`, 'Default');
        await choose(ctx, `${NEW_TITLE} (2/3): effort`, 'Default');
        await choose(ctx, `${NEW_TITLE} (3/3): agent`, 'Default (no agent)');
        const ev = await terminalSince(ctx, since);
        // Every default leaves its flag out, so the CLI starts exactly as `claude` would by hand.
        assert(same(ev.argv, []), `the terminal ran ${JSON.stringify(ev.argv)}`);
        assertInWorkFolder(ctx, ev);
      },
    },
    {
      name: 'new-session-cancel',
      prompt: 'E2E cancel a new session at every step',
      async run(ctx) {
        const since = mark(ctx);
        await sidebarPlus(ctx);
        await atStep(ctx, `${NEW_TITLE}: folder`);
        await cancelStep(ctx);
        await sidebarPlus(ctx);
        await choose(ctx, `${NEW_TITLE}: folder`, 'demo');
        await atStep(ctx, `${NEW_TITLE} (1/3): model`);
        await cancelStep(ctx);
        await sidebarPlus(ctx);
        await choose(ctx, `${NEW_TITLE}: folder`, 'demo');
        await choose(ctx, `${NEW_TITLE} (1/3): model`, 'Opus');
        await atStep(ctx, `${NEW_TITLE} (2/3): effort`);
        await cancelStep(ctx);
        await sidebarPlus(ctx);
        await choose(ctx, `${NEW_TITLE}: folder`, 'demo');
        await choose(ctx, `${NEW_TITLE} (1/3): model`, 'Opus');
        await choose(ctx, `${NEW_TITLE} (2/3): effort`, 'High');
        await atStep(ctx, `${NEW_TITLE} (3/3): agent`);
        await cancelStep(ctx);
        await nothingOpened(ctx, since, 'a cancelled New Claude Code Session');
      },
    },
  ],
};
