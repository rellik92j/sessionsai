// The sample sessions the screenshots are taken over (docs/dev/screenshots.md): a fictional developer, Alex, with five
// projects, six weeks of Claude Code sessions, three GitHub Copilot CLI sessions and two VS Code Chat conversations.
// Everything here is made up: names, paths, ids, hashes and text. The record shapes are the ones the parsers read, as in
// test/fixtures/ (claude-code, claude-subagents, copilot-cli, vscode-chat).
//
// Times are relative to `now`, so the newest session's prompt cache is still warm when the shots are taken. Every
// other choice (costs, times of day) comes from a seeded random generator, so two runs give the same pictures.

import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A small seeded generator (mulberry32), so the sample data is the same on every run. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const random = rng(20261122);
const pick = (list) => list[Math.floor(random() * list.length)];
const between = (lo, hi) => Math.round(lo + random() * (hi - lo));
const hex = (n) => Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join('');
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${pick(['8', '9', 'a', 'b'])}${hex(3)}-${hex(12)}`;

/** Alex's home folder, in the shape of the platform the shots are taken on. */
const WINDOWS = process.platform === 'win32';
const HOME = WINDOWS ? 'C:\\Users\\alex' : '/home/alex';
const join = WINDOWS ? path.win32.join : path.posix.join;
export const projectPath = (name) => join(HOME, 'code', name);
/** Claude Code's folder name for a project: every character that is not a letter or digit becomes '-'. */
const projectDirName = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** The repository the pull request links point at; a placeholder owner. */
const REPO = 'alex-example/web-app';

// ---------- Claude Code logs ----------

/**
 * Builds one Claude Code session log, record by record, in the shapes of test/fixtures/claude-code. Each assistant
 * message is one request: its usage reads the conversation so far from the 1-hour cache and writes what is new.
 */
class ClaudeLog {
  constructor({ id = uuid(), cwd, branch = 'main', start, model = 'claude-opus-5-5', context = 24_000 }) {
    Object.assign(this, { id, cwd, branch, start, model, context });
    this.t = start;
    this.lines = [];
    this.last = null;
    this.subagents = [];
    this.promptId = undefined;
  }

  /** Moves the clock on by `sec` seconds and returns the time as ISO text. */
  tick(sec) {
    this.t += sec * 1000;
    return new Date(this.t).toISOString();
  }

  push(rec, sec = 2) {
    const uuidNow = uuid();
    const full = {
      parentUuid: this.last,
      isSidechain: false,
      ...rec,
      uuid: uuidNow,
      timestamp: this.tick(sec),
      userType: 'external',
      entrypoint: 'cli',
      cwd: this.cwd,
      sessionId: this.id,
      version: '2.1.332',
      gitBranch: this.branch,
    };
    this.lines.push(JSON.stringify(full));
    this.last = uuidNow;
    return full;
  }

  /** A prompt typed by the person. */
  prompt(text, sec = 60) {
    this.promptId = uuid();
    return this.push({ promptId: this.promptId, type: 'user', message: { role: 'user', content: text }, permissionMode: 'default', origin: { kind: 'human' } }, sec);
  }

  /** A slash command typed as the prompt, as Claude Code logs it. */
  command(name, args, sec = 60) {
    return this.prompt(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`, sec);
  }

  /**
   * One request's reply: `parts` are its content blocks, one record each with the same message id, as Claude Code
   * writes them. `grow` is how many new tokens it caches (what the request added to the conversation), `out` its output.
   */
  reply(parts, { grow = between(2_000, 9_000), out = between(150, 900), sec = between(4, 20), model = this.model } = {}) {
    const usage = {
      input_tokens: between(2, 8),
      cache_creation_input_tokens: grow,
      cache_read_input_tokens: this.context,
      output_tokens: out,
      service_tier: 'standard',
      cache_creation: { ephemeral_1h_input_tokens: grow, ephemeral_5m_input_tokens: 0 },
    };
    this.context += grow + out;
    const message = { model, id: `msg_${hex(24)}`, type: 'message', role: 'assistant', stop_reason: parts.some((p) => p.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null, usage };
    const requestId = `req_${hex(24)}`;
    parts.forEach((part, i) => this.push({ message: { ...message, content: [part] }, requestId, type: 'assistant' }, i ? 1 : sec));
    return this;
  }

  text(text, opts) {
    return this.reply([{ type: 'text', text }], opts);
  }

  /** A tool call and its result. `result` is the tool's output; `error` marks it failed. */
  tool(name, input, result, { error = false, toolUseResult, before, ...opts } = {}) {
    const id = `toolu_${hex(24)}`;
    this.reply([...(before ? [{ type: 'text', text: before }] : []), { type: 'tool_use', id, name, input }], opts);
    this.push(
      {
        promptId: this.promptId,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: result, is_error: error }] },
        ...(toolUseResult ? { toolUseResult } : {}),
        sourceToolAssistantUUID: this.last,
      },
      between(1, 6),
    );
    return id;
  }

  /** A subagent run (Agent tool): the call, its own log under subagents/, and the hand-back. */
  agent(type, description, promptText, steps, handback) {
    const agentId = `a${hex(16)}`;
    const id = `toolu_${hex(24)}`;
    this.reply([{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: type, description, prompt: promptText } }]);
    const run = [];
    let t = this.t;
    const at = (sec) => new Date((t += sec * 1000)).toISOString();
    let parent = null;
    const side = (rec) => {
      const u = uuid();
      run.push(JSON.stringify({ parentUuid: parent, isSidechain: true, agentId, sessionId: this.id, cwd: this.cwd, ...rec, uuid: u, timestamp: at(3) }));
      parent = u;
    };
    side({ type: 'user', message: { role: 'user', content: promptText } });
    for (const [name, input, result] of steps) {
      const tid = `toolu_${hex(24)}`;
      side({ type: 'assistant', message: { id: `msg_${hex(24)}`, role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: tid, name, input }], usage: { input_tokens: 4, output_tokens: 60, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 1_200 } } });
      side({ type: 'user', message: { role: 'user', content: [{ tool_use_id: tid, type: 'tool_result', content: result }] } });
    }
    side({ type: 'assistant', message: { id: `msg_${hex(24)}`, role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: handback }], usage: { input_tokens: 4, output_tokens: 220, cache_read_input_tokens: 11_000, cache_creation_input_tokens: 800 } } });
    this.subagents.push({ agentId, type, description, toolUseId: id, text: run.join('\n') + '\n' });
    this.t = t;
    this.push(
      {
        promptId: this.promptId,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: [{ type: 'text', text: handback }] }] },
        toolUseResult: { status: 'completed', agentId, totalDurationMs: 41_000 },
        sourceToolAssistantUUID: this.last,
      },
      2,
    );
  }

  /** A record that is not part of the conversation: a title, a pull request link. */
  meta(rec) {
    this.lines.push(JSON.stringify({ ...rec, sessionId: this.id }));
  }

  /** Writes the log (and any subagent runs) into the sandbox's Claude Code projects folder. */
  write(projectsDir) {
    const dir = path.join(projectsDir, projectDirName(this.cwd));
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${this.id}.jsonl`);
    writeFileSync(file, this.lines.join('\n') + '\n');
    for (const run of this.subagents) {
      const runDir = path.join(dir, this.id, 'subagents');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(path.join(runDir, `agent-${run.agentId}.jsonl`), run.text);
      writeFileSync(path.join(runDir, `agent-${run.agentId}.meta.json`), JSON.stringify({ agentType: run.type, isBuiltIn: true, description: run.description, toolUseId: run.toolUseId, spawnDepth: 1 }));
      utimesSync(path.join(runDir, `agent-${run.agentId}.jsonl`), new Date(this.t), new Date(this.t));
    }
    utimesSync(file, new Date(this.t), new Date(this.t));
    return file;
  }
}

// ---------- the main session: a dark mode toggle in web-app ----------

const SETTINGS_BEFORE = `        <FontSizePicker />`;
const SETTINGS_AFTER = `        <ThemeToggle value={theme} onChange={setTheme} />
        <FontSizePicker />`;
/** The edit's change as Claude Code logs it, with the file's line numbers, so the transcript shows it as a line diff. */
const SETTINGS_PATCH = [
  {
    oldStart: 22,
    oldLines: 5,
    newStart: 22,
    newLines: 6,
    lines: ['     <section className="settings">', '       <h2>Appearance</h2>', '       <div className="settings-row">', '+        <ThemeToggle value={theme} onChange={setTheme} />', '         <FontSizePicker />', '       </div>'],
  },
];

const USE_THEME = `import { useEffect, useState } from 'react';

export type Theme = 'system' | 'light' | 'dark';

const media = window.matchMedia('(prefers-color-scheme: dark)');

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem('theme') as Theme) ?? 'system');
  useEffect(() => {
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && media.matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    localStorage.setItem('theme', theme);
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);
  return [theme, setTheme] as const;
}
`;

const TODOS = [
  'Find where the theme is applied',
  'Add a useTheme hook with system / light / dark',
  'Add the toggle to SettingsPage',
  'Persist the choice in localStorage',
  'Add tests and run the suite',
  'Open a pull request',
];
const todos = (done, active) => ({
  todos: TODOS.map((content, i) => ({ content, status: i < done ? 'completed' : i === active ? 'in_progress' : 'pending', activeForm: content })),
});

/** The session the main screenshot, the transcript, the stats and Keep warm show. It ended a minute ago. */
function darkModeSession(now) {
  const cwd = projectPath('web-app');
  const src = (...p) => join(cwd, 'src', ...p);
  const log = new ClaudeLog({ cwd, branch: 'dark-mode-toggle', start: now - 48 * MIN, context: 31_000 });
  log.meta({ type: 'ai-title', aiTitle: 'Add a dark mode toggle to settings' });
  log.command('start-change', 'dark mode toggle', 0);
  log.tool('Skill', { skill: 'start-change' }, 'Launching skill: start-change', { before: "I'll start a branch for this first." });
  log.tool('Bash', { command: 'git switch -c dark-mode-toggle', description: 'Create the branch' }, "Switched to a new branch 'dark-mode-toggle'");
  log.text('On `dark-mode-toggle`. What should the toggle do?');
  log.prompt('Add a dark mode toggle to the settings page. Default to the OS setting, and remember what I pick.');
  log.tool('TodoWrite', todos(0, 0), 'Todos have been modified successfully.');
  log.agent(
    'Explore',
    'Find theme usage',
    'Find where the app reads or applies a colour theme: CSS variables, data-theme attributes, matchMedia calls.',
    [
      ['Grep', { pattern: 'data-theme|prefers-color-scheme', path: 'src' }, 'src/styles/theme.css\nsrc/App.tsx'],
      ['Read', { file_path: src('styles', 'theme.css') }, ':root { --bg: #fff; }\n[data-theme="dark"] { --bg: #1e1e1e; }'],
    ],
    'The colours are CSS variables in src/styles/theme.css, switched by a data-theme attribute on <html>. Nothing sets that attribute yet, and nothing reads prefers-color-scheme.',
  );
  log.tool('WebSearch', { query: 'matchMedia prefers-color-scheme change event' }, 'MediaQueryList: change event. Fired when the result of the media query changes.');
  log.tool('TodoWrite', todos(1, 1), 'Todos have been modified successfully.');
  log.tool('Read', { file_path: src('App.tsx') }, "import { SettingsPage } from './pages/SettingsPage';\nexport function App() { return <Router />; }");
  log.tool('Write', { file_path: src('hooks', 'useTheme.ts'), content: USE_THEME }, `File created successfully at: ${src('hooks', 'useTheme.ts')}`, { grow: 12_000 });
  log.tool('Edit', { file_path: src('App.tsx'), old_string: 'export function App() {', new_string: "import { useTheme } from './hooks/useTheme';\n\nexport function App() {\n  const [theme, setTheme] = useTheme();", replace_all: false }, `The file ${src('App.tsx')} has been updated successfully.`);
  log.tool('Bash', { command: 'npm test -- theme', description: 'Run the theme tests' }, 'FAIL src/hooks/useTheme.test.ts\n  TypeError: window.matchMedia is not a function', { error: true, grow: 6_000 });
  log.tool('Edit', { file_path: src('setupTests.ts'), old_string: "import '@testing-library/jest-dom';", new_string: "import '@testing-library/jest-dom';\n\nwindow.matchMedia ??= (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });", replace_all: false }, `The file ${src('setupTests.ts')} has been updated successfully.`);
  log.tool('Bash', { command: 'npm test', description: 'Run the full suite' }, 'Test Suites: 24 passed, 24 total\nTests:       161 passed, 161 total', { grow: 8_000 });
  log.tool('TodoWrite', todos(2, 2), 'Todos have been modified successfully.');
  // The edit the transcript shot opens, just above the reply with the table.
  log.tool('Edit', { file_path: src('pages', 'SettingsPage.tsx'), old_string: SETTINGS_BEFORE, new_string: SETTINGS_AFTER, replace_all: false }, `The file ${src('pages', 'SettingsPage.tsx')} has been updated successfully.`, {
    toolUseResult: { filePath: src('pages', 'SettingsPage.tsx'), oldString: SETTINGS_BEFORE, newString: SETTINGS_AFTER, originalFile: null, structuredPatch: SETTINGS_PATCH, userModified: false, replaceAll: false },
  });
  log.text(
    [
      "The toggle is in. Here's how it behaves:",
      '',
      '| Choice | What the page does |',
      '| --- | --- |',
      '| **System** (default) | Follows the OS setting, and switches live when it changes |',
      '| **Light** / **Dark** | Fixed, whatever the OS says |',
      '',
      'The choice is saved in `localStorage`, so it survives a reload. The heart of the hook is two lines:',
      '',
      '```ts',
      "const dark = theme === 'dark' || (theme === 'system' && media.matches);",
      "document.documentElement.dataset.theme = dark ? 'dark' : 'light';",
      '```',
      '',
      'The tests pass. Their first run failed because jsdom has no `matchMedia`, so I added a small stub in `setupTests.ts`.',
    ].join('\n'),
    { out: 1_400 },
  );
  log.prompt('What happens in private mode, where localStorage can throw?', 240);
  log.tool('Edit', { file_path: src('hooks', 'useTheme.ts'), old_string: "    localStorage.setItem('theme', theme);", new_string: "    try {\n      localStorage.setItem('theme', theme);\n    } catch {\n      // Private mode: the choice lasts for this visit only.\n    }", replace_all: false }, `The file ${src('hooks', 'useTheme.ts')} has been updated successfully.`, {
    before: 'Safari throws a `QuotaExceededError` there. The page would still work, but the error would end the effect early, so I wrapped the write:',
  });
  log.text('Now the toggle still works in private mode; the choice just lasts until the tab closes.');
  log.prompt('Looks good. Commit it and open a PR', 300);
  log.tool('Bash', { command: 'git add -A && git commit -m "Add a dark mode toggle to settings"', description: 'Commit' }, '[dark-mode-toggle 4e1c9a2] Add a dark mode toggle to settings\n 5 files changed, 74 insertions(+), 2 deletions(-)', { sec: 6 });
  log.tool('Bash', { command: 'gh pr create --fill', description: 'Open the pull request' }, `https://github.com/${REPO}/pull/128`);
  log.tool('TodoWrite', todos(6, -1), 'Todos have been modified successfully.');
  log.text(`Committed as \`4e1c9a2\` and opened **#128**: https://github.com/${REPO}/pull/128`, { sec: 5 });
  log.meta({ type: 'pr-link', prUrl: `https://github.com/${REPO}/pull/128`, prNumber: 128, prRepository: REPO, timestamp: new Date(log.t).toISOString() });
  // It ended a minute ago, whatever the steps above added up to.
  return retime(log, now - 1 * MIN);
}

/** Shifts every time in a log so that its last record is at `end`. */
function retime(log, end) {
  const shift = end - log.t;
  const move = (line) => {
    const r = JSON.parse(line);
    if (r.timestamp) r.timestamp = new Date(Date.parse(r.timestamp) + shift).toISOString();
    return JSON.stringify(r);
  };
  log.lines = log.lines.map(move);
  for (const run of log.subagents) run.text = run.text.trim().split('\n').map(move).join('\n') + '\n';
  log.t = end;
  log.start += shift;
  return log;
}

// ---------- every other Claude Code session ----------

/**
 * [project, title, prompts, options]. Each prompt gets a reply with a tool call or two; `words` go into the replies,
 * so search finds them. `ago` is when the session ended, in days; without it the session is placed at random.
 */
const SESSIONS = [
  ['web-app', 'Fix flaky checkout integration test', ['The checkout integration test fails about one run in five. Find out why.', 'ship it'], { ago: 26 / 1440, branch: 'fix-checkout-test', context: 600_000, words: 'The test clicked Pay before the cart total had loaded, so it raced the price request.' }],
  ['web-app', 'Race condition when two tabs update the cart', ['Two tabs open on the cart can overwrite each other. How do we stop that?', 'Use an optimistic lock with the version column'], { ago: 2, branch: 'race-condition-cart' }],
  ['web-app', 'Refactor the settings form', ['Split SettingsPage into one component per section', 'What about the error case?'], { ago: 3 }],
  ['web-app', 'Add CSV export to the orders table', ['Add an Export CSV button to the orders table', 'Run the tests again'], { ago: 4 }],
  ['web-app', 'Fix the date picker in Safari', ['The date picker shows an empty box in Safari 17', 'Looks good, commit it'], { ago: 4.2 }],
  ['web-app', 'Show a friendly message when the API rate limit is hit', ['When the API answers 429 the page just spins. Show a message instead.', 'Also retry once after the Retry-After delay'], { ago: 5, words: 'A 429 means the API rate limit was hit; the banner now says when to try again, from the Retry-After header.' }],
  ['web-app', 'Write tests for the invoice PDF', ['Add tests for the invoice PDF: totals, VAT lines and the footer'], { ago: 6 }],
  ['web-app', 'Lazy-load the analytics dashboard', ['The dashboard bundle is 1.2 MB. Split it so the charts load on demand.'], { ago: 8 }],
  ['web-app', 'Keyboard shortcuts for the inbox', ['Add j/k to move through the inbox and e to archive'], { ago: 9 }],
  ['web-app', 'Upgrade React Router to v7', ['Upgrade react-router to v7 and fix what breaks', 'Run the e2e tests too'], { ago: 11, model: 'claude-sonnet-5-5' }],
  ['web-app', 'Fix the broken avatar upload', ['Avatar upload fails for PNGs over 2 MB'], { ago: 13 }],
  ['web-app', 'Add an empty state to the projects list', ['The projects list is blank for new users. Add an empty state with a Create button.'], { ago: 15, model: 'claude-sonnet-5-5' }],
  ['web-app', 'Debounce the search box', ['Searching fires a request on every key. Debounce it.'], { ago: 17, model: 'claude-haiku-5-5' }],
  ['web-app', 'Translate the settings page to German', ['Add German strings for the settings page'], { ago: 20, model: 'claude-sonnet-5-5' }],
  ['web-app', 'Find what makes the first paint slow', ['First paint takes 3 s on a cold cache. Profile it.', 'Inline the critical CSS then'], { ago: 23 }],
  ['web-app', 'Accessible labels for the icon buttons', ['Screen readers announce the toolbar buttons as "button". Fix the labels.'], { ago: 27, model: 'claude-haiku-5-5' }],
  ['web-app', 'Move the feature flags to the config service', ['Read feature flags from the config service instead of the env file'], { ago: 31 }],
  ['web-app', 'Set up Storybook', ['Add Storybook with stories for Button, Card and Modal'], { ago: 36, model: 'claude-sonnet-5-5' }],
  ['api-server', 'Add rate limiting to the login endpoint', ['Add rate limiting to POST /login: 5 tries a minute per IP', 'Return Retry-After with the 429'], { ago: 1.1, branch: 'login-rate-limit', words: 'The rate limit is a sliding window in Redis, 5 attempts a minute per IP, and a blocked request gets a 429 with Retry-After.' }],
  ['api-server', 'Paginate the orders endpoint', ['GET /orders returns everything. Add cursor pagination.', 'Keep the old behaviour behind ?all=true for the admin export'], { ago: 2.3 }],
  ['api-server', 'Fix the N+1 query on the customers page', ['The customers endpoint makes one query per customer for their address'], { ago: 3.4 }],
  ['api-server', 'Migrate sessions from Memcached to Redis', ['Move session storage from Memcached to Redis without logging everyone out', 'Write the migration runbook'], { ago: 7 }],
  ['api-server', 'Webhook retries with backoff', ['Failed webhooks are dropped. Retry them with exponential backoff.'], { ago: 10, words: 'Retries back off exponentially and stop at the rate limit the receiver advertises.' }],
  ['api-server', 'Add OpenAPI docs for the billing routes', ['Generate OpenAPI docs for /billing'], { ago: 12, model: 'claude-sonnet-5-5' }],
  ['api-server', 'Why does the nightly job run twice?', ['The nightly invoice job sometimes runs twice. Why?'], { ago: 14 }],
  ['api-server', 'Validate request bodies with zod', ['Replace the hand-written validators with zod schemas'], { ago: 18 }],
  ['api-server', 'Speed up the test database setup', ['Tests spend 40 s creating the database. Use a template database.'], { ago: 22, model: 'claude-sonnet-5-5' }],
  ['api-server', 'Structured logging with request ids', ['Log JSON with a request id on every line'], { ago: 26 }],
  ['api-server', 'Handle 429s from the payments provider', ['The payments provider sometimes answers 429. Handle it.'], { ago: 30, words: 'The provider rate limit is 100 requests a second; calls now queue and back off when they get a 429.' }],
  ['api-server', 'Soft delete for customers', ['Deleting a customer should hide them, not drop the rows'], { ago: 34 }],
  ['api-server', 'Upgrade to Node 22', ['Upgrade the server to Node 22 and fix the deprecation warnings'], { ago: 39, model: 'claude-sonnet-5-5' }],
  ['mobile-app', 'Push notification permission prompt', ['Ask for notification permission after the first order, not on launch'], { ago: 1.6 }],
  ['mobile-app', 'Fix the Android back button on the checkout screen', ['The Android back button skips the payment step'], { ago: 5.5 }],
  ['mobile-app', 'Offline mode for the order list', ['Cache the order list so it shows offline'], { ago: 12.5, model: 'claude-sonnet-5-5' }],
  ['mobile-app', 'Dark mode for the mobile app', ['Match the web dark theme in the app'], { ago: 19 }],
  ['mobile-app', 'Crash on launch on iOS 17', ['The app crashes on launch on iOS 17.0 only. Here is the crash log.'], { ago: 25 }],
  ['mobile-app', 'Reduce the app bundle size', ['The bundle grew to 48 MB. What can go?'], { ago: 33, model: 'claude-haiku-5-5' }],
  ['docs-site', 'Write the getting started guide', ['Write a getting started page: install, sign in, first project'], { ago: 2.8, model: 'claude-sonnet-5-5' }],
  ['docs-site', 'Document the API rate limits', ['Add a page on the API rate limits and what a 429 means'], { ago: 6.5, model: 'claude-haiku-5-5', words: 'Each key gets 600 requests a minute; past the rate limit the API answers 429 with a Retry-After header.' }],
  ['docs-site', 'Fix the broken links in the changelog', ['The link checker found 14 broken links in the changelog'], { ago: 16, model: 'claude-haiku-5-5' }],
  ['docs-site', 'Search for the docs site', ['Add search to the docs site'], { ago: 28, model: 'claude-sonnet-5-5' }],
  ['infra', 'Terraform for the staging database', ['Add a Terraform module for the staging Postgres'], { ago: 4.6 }],
  ['infra', 'Cut the CI time in half', ['CI takes 22 minutes. Cache the dependencies and split the test job.', 'Now the e2e job'], { ago: 9.5 }],
  ['infra', 'Alert when the error rate goes up', ['Page the on-call when 5xx goes over 2% for 5 minutes'], { ago: 21 }],
  ['infra', 'Rotate the database credentials', ['Rotate the production database password with no downtime'], { ago: 29 }],
  ['infra', 'Nightly backups to a second region', ['Copy the nightly backups to a second region'], { ago: 38, model: 'claude-sonnet-5-5' }],
];

/** Follow-up prompts for sessions that run on a little. */
const FOLLOW_UPS = ['Run the tests again', 'Looks good, commit it', 'What about the error case?', 'ship it', 'Can you make that smaller?', 'Add a test for it'];

/** What each reply works on: a tool call that fits the project. */
const STEPS = {
  'web-app': [['Read', 'src/pages/OrdersPage.tsx'], ['Edit', 'src/components/Table.tsx'], ['Bash', 'npm test']],
  'api-server': [['Read', 'src/routes/orders.ts'], ['Edit', 'src/middleware/auth.ts'], ['Bash', 'npm run test:api']],
  'mobile-app': [['Read', 'app/screens/Checkout.tsx'], ['Edit', 'app/navigation/index.ts'], ['Bash', 'npx expo doctor']],
  'docs-site': [['Read', 'docs/guide/intro.md'], ['Write', 'docs/guide/getting-started.md'], ['Bash', 'npm run build']],
  infra: [['Read', 'terraform/staging/main.tf'], ['Edit', '.github/workflows/ci.yml'], ['Bash', 'terraform plan']],
};

const REPLIES = [
  'Done. The change is small and covered by a test.',
  'Fixed, and the suite passes.',
  "That's in. I left the old path in place behind a flag so it can be rolled back.",
  'Updated. Two files changed; nothing else depends on them.',
];

/** One of the many sessions: a prompt or two, each with a tool call and a short reply. */
function plainSession(now, [project, title, prompts, opts], i) {
  const cwd = projectPath(project);
  const end = now - opts.ago * DAY;
  // Working hours on a weekday (a weekend moves back to the Friday), unless it ended less than a day ago.
  const ended = opts.ago < 1 ? end : (() => {
    const d = new Date(end);
    if (d.getDay() === 6) d.setDate(d.getDate() - 1);
    if (d.getDay() === 0) d.setDate(d.getDate() - 2);
    d.setHours(between(9, 17), between(0, 59), 0, 0);
    return Math.min(d.getTime(), now - 2 * HOUR);
  })();
  const extra = prompts.length < 2 && random() < 0.4 ? [pick(FOLLOW_UPS)] : [];
  const log = new ClaudeLog({ cwd, branch: opts.branch ?? 'main', start: ended - 30 * MIN, model: opts.model ?? 'claude-opus-5-5', context: opts.context ?? between(18_000, 40_000) });
  log.meta({ type: 'ai-title', aiTitle: title });
  [...prompts, ...extra].forEach((text, n) => {
    log.prompt(text, n ? between(60, 600) : 0);
    for (const [tool, file] of STEPS[project].slice(0, between(1, 3))) {
      const full = join(cwd, ...file.split('/'));
      if (tool === 'Bash') log.tool('Bash', { command: file, description: 'Run the checks' }, 'All checks passed.');
      else if (tool === 'Read') log.tool('Read', { file_path: full }, '// file contents');
      else if (tool === 'Write') log.tool('Write', { file_path: full, content: '# Getting started\n' }, `File created successfully at: ${full}`);
      else log.tool('Edit', { file_path: full, old_string: 'const limit = 10;', new_string: 'const limit = 25;', replace_all: false }, `The file ${full} has been updated successfully.`);
    }
    log.text(n === 0 && opts.words ? opts.words : pick(REPLIES), { grow: between(3_000, 30_000) * (i % 3 === 0 ? 3 : 1), out: between(300, 2_500) });
  });
  return retime(log, ended);
}

/**
 * The session Chat here is shown in: it has to run in a folder that exists, so it lives in the sandbox (`cwd`), not
 * under Alex's home. It is written only just before its shot, so the sidebar in the other shots never lists it.
 */
export function chatSession(now, cwd) {
  const log = new ClaudeLog({ cwd, branch: 'dark-mode-toggle', start: now - DAY, context: 52_000 });
  log.meta({ type: 'ai-title', aiTitle: 'Release the dark mode toggle' });
  log.prompt('Add a CHANGELOG entry for the dark mode toggle', 0);
  log.tool('Edit', { file_path: join(cwd, 'CHANGELOG.md'), old_string: '## Unreleased', new_string: '## Unreleased\n\n- Dark mode: pick System, Light or Dark under Settings > Appearance.', replace_all: false }, 'The file CHANGELOG.md has been updated successfully.');
  log.text('Added under **Unreleased**: "Dark mode: pick System, Light or Dark under Settings > Appearance."');
  return retime(log, now - DAY + 20 * MIN);
}

// ---------- GitHub Copilot CLI ----------

/** A Copilot CLI session: session-state/<id>/events.jsonl and workspace.yaml, as test/fixtures/copilot-cli has them. */
function copilotSession(copilotDir, { project, title, branch, model, end, turns }) {
  const id = uuid();
  const cwd = projectPath(project);
  const dir = path.join(copilotDir, 'session-state', id);
  mkdirSync(dir, { recursive: true });
  let t = end - 20 * MIN;
  const at = (sec) => new Date((t += sec * 1000)).toISOString();
  const rec = (type, data, sec = 2) => ({ type, data, id: hex(14), timestamp: at(sec) });
  const records = [rec('session.start', { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '0.0.330', context: { cwd, branch } }, 0), rec('session.model_change', { newModel: model })];
  turns.forEach(([prompt, tool, reply], n) => {
    records.push(rec('user.message', { content: prompt, transformedContent: prompt, attachments: [] }, n ? 120 : 5));
    records.push(rec('assistant.turn_start', { turnId: String(n) }));
    const call = `call_${hex(8)}`;
    records.push(rec('assistant.message', { messageId: `m${n}a`, content: tool.say, toolRequests: [{ toolCallId: call, name: tool.name, arguments: tool.args, type: 'function' }] }, 6));
    records.push(rec('tool.execution_start', { toolCallId: call, toolName: tool.name, arguments: tool.args }));
    records.push(rec('tool.execution_complete', { toolCallId: call, success: true, result: { content: tool.result, detailedContent: tool.result } }, 3));
    records.push(rec('assistant.message', { messageId: `m${n}b`, content: reply, toolRequests: [] }, 15));
    records.push(rec('assistant.turn_end', { turnId: String(n) }));
  });
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'workspace.yaml'), [`id: ${id}`, `cwd: ${cwd}`, `branch: ${branch}`, `summary: "${title}"`, `created_at: ${records[0].timestamp}`, `updated_at: ${new Date(t).toISOString()}`, ''].join('\n'));
  utimesSync(file, new Date(t), new Date(t));
  return { id, title };
}

// ---------- VS Code Chat ----------

/** A VS Code Chat conversation: workspaceStorage/<hash>/chatSessions/<id>.jsonl, as test/fixtures/vscode-chat has it. */
function vscodeChat(userDir, { project, title, end, turns }) {
  const id = uuid();
  const storage = path.join(userDir, 'workspaceStorage', hex(32));
  const dir = path.join(storage, 'chatSessions');
  mkdirSync(dir, { recursive: true });
  // The folder the chat's workspace is: Alex's project. It need not exist; only its name is read.
  writeFileSync(path.join(storage, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(projectPath(project)).href }));
  let t = end - 10 * MIN;
  const lines = [{ kind: 0, v: { version: 3, creationDate: t, initialLocation: 'panel', responderUsername: 'GitHub Copilot', sessionId: id, hasPendingEdits: false, requests: [], pendingRequests: [], inputState: {} } }];
  turns.forEach(([prompt, reply], n) => {
    t += (n ? 180 : 20) * 1000;
    lines.push({ kind: 2, k: ['requests'], v: [{ requestId: `request_${hex(8)}`, timestamp: t, modelId: 'copilot/gpt-5', message: { text: prompt, parts: [] }, response: [], result: {} }] });
    lines.push({ kind: 2, k: ['requests', n, 'response'], v: [{ kind: 'markdownContent', content: { value: reply } }] });
    lines.push({ kind: 1, k: ['requests', n, 'result'], v: { timings: { totalElapsed: between(3_000, 12_000) }, metadata: {} } });
  });
  lines.push({ kind: 1, k: ['customTitle'], v: title });
  lines.push({ kind: 1, k: ['lastMessageDate'], v: t });
  const file = path.join(dir, `${id}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  utimesSync(file, new Date(t), new Date(t));
  return { id, title };
}

// ---------- all of it ----------

/**
 * Writes every sample session into the sandbox (`s` from makeSandbox) and returns the ones the shots open, as
 * { id, title }. `now` is the time the shots are taken around.
 */
export function writeSampleSessions(s, now) {
  const projects = path.join(s.claudeConfig, 'projects');
  const main = darkModeSession(now);
  main.write(projects);
  const plain = SESSIONS.map((def, i) => plainSession(now, def, i));
  for (const log of plain) log.write(projects);
  const copilot = [
    copilotSession(s.copilot, {
      project: 'web-app',
      title: 'Fix the login redirect loop',
      branch: 'fix-login-redirect',
      model: 'claude-sonnet-4.5',
      end: now - 3 * HOUR,
      turns: [
        ['After signing in, the app bounces between /login and /home. Why?', { name: 'view', args: { path: 'src/router.tsx' }, result: '12. if (!session) return <Navigate to="/login" />', say: 'Let me look at the router guard.' }, 'The guard reads the session before it has loaded, so it sees no session and sends you back to /login. It should wait for the session request to finish.'],
        ['Fix it so the guard waits', { name: 'edit', args: { path: 'src/router.tsx', old_str: 'if (!session)', new_str: 'if (status === "loading") return <Spinner />;\n  if (!session)' }, result: 'File edited.', say: 'The guard now waits for the session.' }, 'Fixed. While the session loads the guard shows a spinner, and only redirects once it knows you are signed out.'],
      ],
    }),
    copilotSession(s.copilot, {
      project: 'api-server',
      title: 'Add retries to the email sender',
      branch: 'email-retries',
      model: 'gpt-5',
      end: now - 2.2 * DAY,
      turns: [['Emails fail when the mail API rate limit is hit. Add retries.', { name: 'view', args: { path: 'src/email/send.ts' }, result: 'await client.send(message);', say: 'Checking the sender.' }, 'The sender now retries a 429 from the mail API up to three times, waiting as long as its rate limit header asks.']],
    }),
    copilotSession(s.copilot, {
      project: 'mobile-app',
      title: 'Why does the Android build fail?',
      branch: 'main',
      model: 'claude-sonnet-4.5',
      end: now - 8 * DAY,
      turns: [['The Android build fails with "duplicate class". Why?', { name: 'bash', args: { command: './gradlew app:dependencies', description: 'List dependencies' }, result: '+--- androidx.core:core:1.9.0 -> 1.13.1', say: 'Looking at the dependency tree.' }, 'Two libraries bring different versions of androidx.core. Pinning it to 1.13.1 in build.gradle fixes the build.']],
    }),
  ];
  const chats = [
    vscodeChat(s.vscodeUser, {
      project: 'web-app',
      title: 'Explain the checkout state machine',
      end: now - 5 * HOUR,
      turns: [
        ['Explain the checkout state machine in checkout.ts', 'Checkout moves through **cart**, **address**, **payment** and **done**. Each step can only go forward once its form is valid, and going back keeps what you entered.'],
        ['Where does it handle a declined card?', 'In the **payment** step: a declined card keeps you there and shows the reason from the payment provider.'],
      ],
    }),
    vscodeChat(s.vscodeUser, {
      project: 'docs-site',
      title: 'CSS grid for the settings layout',
      end: now - 1.3 * DAY,
      turns: [['Two-column settings layout that stacks on mobile', 'Use `grid-template-columns: repeat(auto-fit, minmax(280px, 1fr))`: two columns when there is room, one on a phone.']],
    }),
  ];
  return {
    main: { id: main.id, title: 'Add a dark mode toggle to settings' },
    copilot: copilot[0],
    vscodeChat: chats[0],
    counts: { claude: 1 + plain.length, copilot: copilot.length, vscodeChat: chats.length },
  };
}

/** The Chat here session's log, written into the sandbox's projects folder; returns { id, title, file }. */
export function writeChatSession(s, now, cwd) {
  const log = chatSession(now, cwd);
  const file = log.write(path.join(s.claudeConfig, 'projects'));
  return { id: log.id, title: 'Release the dark mode toggle', file };
}
