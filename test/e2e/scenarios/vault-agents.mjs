// The vault-agents area: SessionsAI: Add Agents to a Repo… (SA-500), from the palette and from the Agent Vault view's …
// menu, and a worker started as the new agent; SessionsAI: Tailor Agents with Claude… (SA-867, SA-872); and SessionsAI: Add a Project to the Agent Vault… (SA-875). Each scenario has a vault and a repo of its own in the sandbox, and the
// repo is the project's saved folder, so it is a row of the folder picker, after the window's folder, and no project is asked for. See docs/dev/e2e.md.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { assert, clickMenuItem, events, frameWith, modal, projectDirName, ROOT, waitFor } from '../harness.mjs';
import { withSetting } from './resume.mjs';
import { chooseIn, withSimpleDialog } from './vault-create.mjs';
import { assertWorktree, clickStart, eventsSince, markNow, removeOtherVault, runCommand, toastText, vaultHeader, vaultView } from './vault.mjs';

const { VaultService } = createRequire(import.meta.url)(path.join(ROOT, 'vendor', 'vault', 'host.cjs'));
const COMMAND = 'Add Agents to a Repo…';
const TAILOR = 'Tailor Agents with Claude…';
const ADD_PROJECT = 'Add a Project to the Agent Vault…';
const PROJECTS = 'agentVault.projects';
const FILES = ['orchestrator.md', 'reviewer.md', 'worker.md'];
/** What a repo with a package.json is offered. */
const RULES = ['gh pr merge', 'gh release create', 'npm publish'].flatMap((c) => [`Bash(${c} *)`, `PowerShell(${c} *)`]);

const settings = (ctx) => events(ctx.s).filter((e) => e.event === 'settings').at(-1).values;
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
const agentsDir = (repo) => path.join(repo, '.claude', 'agents');
const settingsFile = (repo) => path.join(repo, '.claude', 'settings.json');
/** The box that offers the rules that ask before a merge, release or publish (SA-600). */
const rulesOffer = (ctx) => modal(ctx, 'Also have Claude Code and Copilot CLI ask before a merge, release or publish?');
/** The hook for Copilot CLI (SA-888), and the commands it lists. */
const hookFile = (repo) => path.join(repo, '.github', 'hooks', 'sessionsai-ask-first.json');
const hookAsks = (repo) => {
  const { env } = JSON.parse(readFileSync(hookFile(repo), 'utf8')).hooks.preToolUse[0];
  return [env.SESSIONSAI_ASKS_BEFORE, env.SESSIONSAI_ASKS_BEFORE_NAMED].filter(Boolean).join('; ');
};
const agentFiles = (repo) => (existsSync(agentsDir(repo)) ? readdirSync(agentsDir(repo)).sort() : []);
/** What is in `dir`'s `.claude`, or that there is none. */
const claudeFolder = (dir) => {
  const folder = path.join(dir, '.claude');
  return existsSync(folder) ? `[${readdirSync(folder, { recursive: true }).sort().join(', ')}]` : 'none';
};
const widget = (ctx) => ctx.page.locator('.quick-input-widget');
const button = (box, label) => box.locator('.monaco-button', { hasText: new RegExp(`^${label}$`) });

/** The input of the box or picker whose title has `title`. */
async function box(ctx, title) {
  await waitFor(`the box "${title}"`, async () => (await widget(ctx).isVisible()) && ((await widget(ctx).locator('.quick-input-title').first().innerText()) || '').includes(title), 15_000);
  return widget(ctx).locator('.quick-input-box input').first();
}
/** Picks the row of `folder` in the folder picker of the command titled `command`. */
async function pickFolder(ctx, folder, command = 'Add Agents to a Repo') {
  await box(ctx, `${command}: folder`);
  await widget(ctx).locator('.quick-input-list .monaco-list-row', { hasText: path.basename(folder) }).first().click();
}

/** The labels of the open picker's rows, once its title has `title`. */
async function rows(ctx, title) {
  await box(ctx, title);
  return waitFor(`the rows of "${title}"`, async () => {
    const all = await widget(ctx).locator('.quick-input-list .monaco-list-row .quick-input-list-row:first-child .monaco-icon-label-container .label-name').allInnerTexts();
    return all.length ? all.map((t) => t.replace(/\u00a0/g, ' ')) : null;
  }, 10_000);
}
const WAY = 'how work is done';
const LIVE = 'changes outside the folder';
const COMMANDS = 'commands to ask about';
/** Checks that `first` is the first row of the picker titled `title`, and takes it with Enter. */
async function takeFirst(ctx, title, first) {
  const all = await rows(ctx, title);
  assert(all[0] === first, `the first row of "${title}" is not ${first}: ${all}`);
  await (await box(ctx, title)).press('Enter');
}
/** Picks the row labelled `label` in the picker titled `title`. */
async function take(ctx, title, label) {
  await rows(ctx, title);
  await widget(ctx).locator('.quick-input-list .monaco-list-row', { hasText: label }).first().click();
}

/**
 * Runs `fn({ repo, vault, frame })` with a vault of one project and one ready item, DEMO-1, given to sessions, and a repo
 * with one commit, the project's saved folder unless `folder` is another. `files` are added to the repo, uncommitted. With
 * `remote` it has one, that nothing answers for; with `plain` it is a folder with one text file and no Git.
 */
async function withRepo(ctx, fn, { files = {}, folder, remote, plain } = {}) {
  const dir = mkdtempSync(path.join(ctx.s.dir, 'add-agents-'));
  const vault = path.join(dir, 'vault');
  const repo = path.join(dir, 'demo-repo');
  mkdirSync(vault);
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo work' });
    await svc.createItem({ project: 'DEMO', summary: 'E2E try the new worker' });
  } finally {
    await svc.close();
  }
  writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Synthetic protocol for the end-to-end tests\n');
  mkdirSync(repo);
  if (plain) {
    writeFileSync(path.join(repo, 'notes.md'), 'Synthetic.\n');
  } else {
    writeFileSync(path.join(repo, 'package.json'), '{ "scripts": { "test": "node --test" } }\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'synthetic');
    if (remote) git(repo, 'remote', 'add', 'origin', 'https://example.com/none.git');
  }
  if (Object.keys(files).length) mkdirSync(agentsDir(repo), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(agentsDir(repo), name), text);
  try {
    // 100: no usage figure an earlier scenario left makes the start ask (SA-460).
    const quiet = (run) => withSetting(ctx, 'agentVault.workerUsageWarnFiveHour', 100, () => withSetting(ctx, 'agentVault.workerUsageWarnWeekly', 100, run));
    await quiet(() =>
      withSetting(ctx, 'agentVault.giveToSessions', true, () =>
        withSetting(ctx, PROJECTS, { DEMO: { folder: folder === 'vault' ? vault : repo } }, () =>
          withSetting(ctx, 'agentVault.folder', vault, async () => {
            const frame = await vaultView(ctx);
            await waitFor("the view to show the vault's rows", () => frame.$('.row[data-key="DEMO-1"]').catch(() => null), 20_000);
            await fn({ repo, vault, frame });
          }),
        ),
      ),
    );
  } finally {
    await removeOtherVault(vault);
    try {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // A worker still in its worktree holds it on Windows; the sandbox goes at the end of the run.
    }
  }
}

const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** A repo named web-shop beside `repo`, with one commit, that no project uses. */
function secondRepo(repo) {
  const shop = path.join(path.dirname(repo), 'web-shop');
  mkdirSync(shop);
  writeFileSync(path.join(shop, 'package.json'), '{ "scripts": { "test": "node --test" } }\n');
  git(shop, 'init', '-q', '-b', 'main');
  git(shop, 'add', '.');
  git(shop, 'commit', '-q', '-m', 'synthetic');
  return shop;
}

/** The text of each row of the open picker, once its title has `title`. */
async function wholeRows(ctx, title) {
  await rows(ctx, title);
  return (await widget(ctx).locator('.quick-input-list .monaco-list-row').allInnerTexts()).map((t) => t.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim());
}

/** Runs the command labelled `label` from the view's … menu. */
async function fromMenu(ctx, label) {
  const header = vaultHeader(ctx);
  await header.hover();
  await header.locator('.codicon-toolbar-more').click();
  await clickMenuItem(ctx.page.locator('.monaco-menu .action-item', { hasText: label }).first(), { what: label });
}

/** The page of the tab Tailor opened, with the message in its box, which begins with `start`, and that message. Nothing may have started since `since`. */
async function tailorTab(ctx, since, start = "Fit this folder's agent vault agents to how I work.") {
  const frame = await frameWith(ctx.page, 'body[data-session^="claude:new-"] #composer', "Tailor's tab");
  const text = await waitFor('the message in the box', () => frame.$eval('#composer-input', (el) => el.value || null), 10_000);
  assert(text.startsWith(start), `the box has ${text.slice(0, 200)}`);
  // A process would record its start within about a second.
  await new Promise((r) => setTimeout(r, 2_000));
  assert(!eventsSince(ctx, since).some((e) => e.event === 'start'), 'something started before the message was sent');
  return { frame, text };
}
const shippedRole = (name) => `---\nname: ${name}\ndescription: Synthetic.\n---\n<!-- SessionsAI agent roles, template 2. -->\n\nSynthetic.\n\n## How work is done here\n\n**In the folder.** Synthetic.\n\n### Checking\n\nSynthetic.\n\n## What you never do\n\nSynthetic.\n`;

/** An agent of template 1, as Add Agents of 0.6.103 to 0.6.106 wrote it for DEMO. */
const olderRole = (file) => {
  const values = { KEY: 'DEMO', BASE: '`main`', TESTS: '`npm test`' };
  return readFileSync(path.join(ROOT, 'templates', 'agents', 'template-1', file), 'utf8').replace(/\r\n/g, '\n').replace(/\{\{([A-Z]+)\}\}/g, (_, name) => values[name]);
};

const mine = '---\nname: my-worker\ndescription: Synthetic agent that was there before.\n---\n\nMine.\n';

export default {
  name: 'vault-agents',
  scenarios: [
    {
      name: 'vault-agents-add-and-start',
      prompt: 'E2E vault agents add and start',
      async run(ctx) {
        await withRepo(ctx, async ({ repo, frame }) => {
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, repo);
          await takeFirst(ctx, WAY, 'Pull requests');
          const base = await box(ctx, 'base branch');
          assert((await base.inputValue()) === 'main', `the base branch is ${await base.inputValue()}`);
          await base.press('Enter');
          const tests = await box(ctx, 'test command');
          assert((await tests.inputValue()) === 'npm test', `the test command is ${await tests.inputValue()}`);
          await tests.press('Enter');
          const ask = await modal(ctx, 'Add agents for DEMO to');
          const text = await ask.innerText();
          for (const part of [...FILES.map((f) => `${path.join('.claude', 'agents', f)} (new)`), 'project DEMO, and test with npm test', 'Pull requests. Each item gets a branch from main and a pull request into it.', 'Git will show the new files', 'The new files are for Claude Code and GitHub Copilot CLI.']) {
            assert(text.includes(part), `the confirmation has no "${part}": ${text}`);
          }
          assert(!agentFiles(repo).length, 'something was written before Add');
          await button(ask, 'Add').click();
          const offer = await rulesOffer(ctx);
          const rules = await offer.innerText();
          for (const part of ['The agents are added.', `${path.join('demo-repo', '.claude', 'settings.json')} (new file)`, ...RULES, 'Git will show it as a new file', `${path.join('demo-repo', '.github', 'hooks', 'sessionsai-ask-first.json')} (new file)`, '• gh pr merge, gh release create, npm publish', 'written another way gets past them']) {
            assert(rules.includes(part), `the offer has no "${part}": ${rules}`);
          }
          assert(JSON.stringify(agentFiles(repo)) === JSON.stringify(FILES), `the repo has ${agentFiles(repo)}`);
          assert(!existsSync(settingsFile(repo)) && !existsSync(hookFile(repo)), 'something was written before Add for Both');
          await button(offer, 'Add for Both').click();
          const toast = ctx.page.locator('.notification-toast', { hasText: 'Added worker.md, reviewer.md and orchestrator.md' });
          await toast.waitFor({ state: 'visible', timeout: 10_000 });
          for (const part of ['Added 6 rules to', 'Added the hook that has Copilot CLI ask']) assert((await toast.innerText()).includes(part), `the message has no "${part}": ${await toast.innerText()}`);
          assert(hookAsks(repo) === 'gh pr merge, gh release create, npm publish', `the hook asks before ${hookAsks(repo)}`);
          const asks = (file) => JSON.stringify(JSON.parse(readFileSync(file, 'utf8')).permissions?.ask);
          assert(asks(settingsFile(repo)) === JSON.stringify(RULES), `the settings file asks for ${asks(settingsFile(repo))}`);
          assert(!settings(ctx)[PROJECTS].DEMO.agent, 'the agent was saved without a click');
          await button(toast, "Use for DEMO's Workers").click();
          await waitFor('the agent to be saved', () => settings(ctx)[PROJECTS].DEMO.agent === 'worker', 10_000);

          // The files are not committed, and the repo has no agents in Git: the worker's Claude Code reads them from the repo.
          const since = markNow(ctx);
          await clickStart(frame, 'DEMO-1');
          const started = await waitFor('the worker to start', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker' && e.key === 'DEMO-1'), 30_000);
          assert(started.agent === 'worker', `it started as ${started.agent}`);
          assertWorktree(repo, started.cwd, 'DEMO-1');
          const { args } = await waitFor('the stand-in to start', () => eventsSince(ctx, since).find((e) => e.event === 'start' && e.args.includes('--agent')), 20_000);
          assert(args[args.indexOf('--agent') + 1] === 'worker', `--agent was ${args[args.indexOf('--agent') + 1]}`);
          // Nor is the settings file, which the worker's worktree doesn't have: its rules are passed on.
          const passed = args[args.indexOf('--settings') + 1];
          assert(args.includes('--settings') && asks(passed) === JSON.stringify(RULES), `the worker was given ${args.includes('--settings') ? asks(passed) : 'no settings'}`);
        }, { remote: true });
      },
    },
    {
      name: 'vault-agents-local-branches',
      prompt: 'E2E vault agents local branches',
      async run(ctx) {
        await withRepo(ctx, async ({ repo }) => {
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, repo);
          await takeFirst(ctx, WAY, 'Local branches');
          await takeFirst(ctx, LIVE, 'Ask before each change');
          await (await box(ctx, COMMANDS)).press('Enter');
          await (await box(ctx, 'base branch')).press('Enter');
          await (await box(ctx, 'test command')).press('Enter');
          const ask = await modal(ctx, 'Add agents for DEMO to');
          const text = await ask.innerText();
          for (const part of ['Local branches. Each item gets a branch from main on this computer, and is merged into main after your yes.', 'Before each change to anything outside the folder', 'they ask you']) {
            assert(text.includes(part), `the confirmation has no "${part}": ${text}`);
          }
          assert(!agentFiles(repo).length, 'something was written before Add');
          await button(ask, 'Add').click();
          // Nothing to merge on GitHub without a remote: the merge is Git's.
          const offer = await rulesOffer(ctx);
          const rules = await offer.innerText();
          assert(!rules.includes('gh pr merge') && rules.includes('Bash(git merge *)') && rules.includes('Bash(npm publish *)') && !rules.includes('(*'), `the offer is ${rules}`);
          await button(offer, 'Not Now').click();
          await waitFor('the files to be told', async () => (await toastText(ctx)).includes('Added worker.md, reviewer.md and orchestrator.md'), 10_000);
          assert(JSON.stringify(agentFiles(repo)) === JSON.stringify(FILES), `the repo has ${agentFiles(repo)}`);
          for (const f of FILES) {
            const role = readFileSync(path.join(agentsDir(repo), f), 'utf8');
            assert(role.includes('**Local branches.**') && role.includes("**A change waits for the user's yes.**"), `${f} has another text`);
          }
        });
      },
    },
    {
      name: 'vault-agents-live-rules',
      prompt: 'E2E vault agents live rules',
      async run(ctx) {
        await withRepo(
          ctx,
          async ({ repo }) => {
            const asks = () => JSON.stringify(JSON.parse(readFileSync(settingsFile(repo), 'utf8')).permissions.ask);
            const both = (...patterns) => patterns.flatMap((p) => [`Bash(${p})`, `PowerShell(${p})`]);
            const start = async (live) => {
              await runCommand(ctx, COMMAND);
              await pickFolder(ctx, repo);
              await takeFirst(ctx, WAY, 'In the folder');
              await take(ctx, LIVE, live);
            };
            await start('Ask before each change');
            // What can't be a rule keeps the box open and says why.
            const commands = await box(ctx, COMMANDS);
            const said = widget(ctx).locator('.quick-input-message');
            assert((await said.innerText()).includes('psql alone asks before every read as well'), `the box says ${await said.innerText()}`);
            await commands.fill('demodesk set, git');
            await waitFor('it to refuse git alone', async () => (await said.innerText()).includes('git alone would ask about almost everything'), 5_000);
            await commands.press('Enter');
            await new Promise((r) => setTimeout(r, 500));
            assert((await widget(ctx).locator('.quick-input-title').first().innerText()).includes(COMMANDS), 'it went on with a command that was refused');
            await commands.fill('demodesk set, demosql');
            await waitFor('the refusal to go', async () => !(await said.innerText()).includes('git alone'), 5_000);
            await commands.press('Enter');
            await (await box(ctx, 'checks')).press('Enter');
            await button(await modal(ctx, 'Add agents for DEMO to'), 'Add').click();
            const offer = await modal(ctx, 'Also have Claude Code and Copilot CLI ask before a command you named?');
            const text = await offer.innerText();
            const rules = both('*demodesk* set *', '*demodesk* set', '*demosql*');
            for (const part of [...rules, 'You named demosql without the part that makes a change', "No rule sees what a command doesn't say"]) assert(text.includes(part), `the offer has no "${part}": ${text}`);
            assert(!existsSync(settingsFile(repo)), 'the rules were written before Add Rules');
            await button(offer, 'Only Claude Code').click();
            await waitFor('the rules to be told', async () => (await toastText(ctx)).includes('Added 6 rules to'), 10_000);
            assert(!existsSync(hookFile(repo)), 'Only Claude Code wrote the hook');
            assert(asks() === JSON.stringify(rules), `the settings file asks for ${asks()}`);

            // With the agents there, another command can be named. Only its rules are new.
            await runCommand(ctx, COMMAND);
            await pickFolder(ctx, repo);
            const more = await box(ctx, COMMANDS);
            await more.fill('demodesk purge');
            await more.press('Enter');
            const again = await modal(ctx, 'Nothing was added: the agents are there already.');
            // The first two were named in the last run, and the hook gets them from their rules.
            const now = await again.innerText();
            assert(!now.includes('*demosql*') && now.includes('• demodesk set, demosql, demodesk purge'), now);
            await button(again, 'Add for Both').click();
            rules.push(...both('*demodesk* purge *', '*demodesk* purge'));
            await waitFor('the new rules', () => asks() === JSON.stringify(rules), 10_000);
            await waitFor('the hook', () => existsSync(hookFile(repo)) && hookAsks(repo) === 'demodesk set, demosql, demodesk purge', 10_000);

            // The other choice has no box, the first time or with the agents there, and no rules.
            for (const part of ['agents', 'settings.json']) rmSync(path.join(repo, '.claude', part), { recursive: true });
            await start("Leave it to Claude Code's permission mode");
            await (await box(ctx, 'checks')).press('Enter');
            await button(await modal(ctx, 'Add agents for DEMO to'), 'Add').click();
            await waitFor('the files', () => agentFiles(repo).length === 3, 10_000);
            await runCommand(ctx, COMMAND);
            await pickFolder(ctx, repo);
            await waitFor('it to say that all three are there', async () => (await toastText(ctx)).includes('so nothing was added'), 10_000);
            assert(!(await widget(ctx).isVisible()) && !(await ctx.page.locator('.monaco-dialog-box').count()), 'it asked for commands, or offered rules');
            assert(!existsSync(settingsFile(repo)), 'rules were written for the other choice');
          },
          { plain: true },
        );
      },
    },
    {
      name: 'vault-agents-no-git',
      prompt: 'E2E vault agents no git',
      async run(ctx) {
        await withRepo(
          ctx,
          async ({ repo }) => {
            await runCommand(ctx, COMMAND);
            await pickFolder(ctx, repo);
            await take(ctx, WAY, 'Pull requests');
            const refused = await modal(ctx, "Pull requests can't be used in");
            const why = await refused.innerText();
            assert(why.includes('It is in no Git repository') && why.includes('Nothing was changed.'), why);
            await button(refused, 'Choose Another Way').click();
            await takeFirst(ctx, WAY, 'In the folder');
            await takeFirst(ctx, LIVE, 'Ask before each change');
            await (await box(ctx, COMMANDS)).press('Enter');
            await (await box(ctx, 'checks')).press('Enter');
            const ask = await modal(ctx, 'Add agents for DEMO to');
            const text = await ask.innerText();
            for (const part of ['In the folder. Agents change the files in', 'The folder has no Git', 'they ask you']) assert(text.includes(part), `the confirmation has no "${part}": ${text}`);
            await button(ask, 'Add').click();
            // The message comes at once: nothing here merges, releases or publishes, so no rules are offered.
            const toast = ctx.page.locator('.notification-toast', { hasText: 'Added worker.md, reviewer.md and orchestrator.md' });
            await toast.waitFor({ state: 'visible', timeout: 10_000 });
            assert(!(await ctx.page.locator('.monaco-dialog-box').count()), 'a box is open: the rules were offered');
            for (const f of FILES) {
              const role = readFileSync(path.join(agentsDir(repo), f), 'utf8');
              assert(role.includes('**In the folder.**') && role.includes("**A change waits for the user's yes.**") && !role.includes('isolation:'), `${f} has another text`);
            }
            assert(!existsSync(settingsFile(repo)) && !existsSync(path.join(repo, '.git')), 'a settings file or a repo was made');
            await button(toast, "Use for DEMO's Workers").click();
            const saved = await waitFor('the agent to be saved', () => (settings(ctx)[PROJECTS].DEMO.agent ? settings(ctx)[PROJECTS].DEMO : null), 10_000);
            assert(saved.agent === 'worker' && saved.worktree === false, `the setting is ${JSON.stringify(saved)}`);
            // The message comes back with the other button, which opens Tailor for this folder and asks for none (SA-867).
            const since = markNow(ctx);
            const again = ctx.page.locator('.notification-toast', { hasText: "DEMO's workers start in this folder as worker from now on." });
            await again.waitFor({ state: 'visible', timeout: 10_000 });
            await button(again, 'Tailor with Claude…').click();
            await tailorTab(ctx, since);
          },
          { plain: true },
        );
      },
    },
    {
      name: 'vault-agents-existing-kept',
      prompt: 'E2E vault agents existing kept',
      async run(ctx) {
        await withRepo(
          ctx,
          async ({ repo }) => {
            const add = async () => {
              await fromMenu(ctx, COMMAND);
              await pickFolder(ctx, repo);
            };
            await add();
            await takeFirst(ctx, WAY, 'Pull requests');
            await (await box(ctx, 'base branch')).press('Enter');
            const tests = await box(ctx, 'test command');
            await tests.fill('');
            await tests.press('Enter');
            const ask = await modal(ctx, 'Add agents for DEMO to');
            const text = await ask.innerText();
            for (const part of ['worker.md (already there, stays as it is)', "worker.md stays as it is. SessionsAI can't read from it how work is done", 'reviewer.md (new)', 'The worker.md that is there holds no agent named worker', "look for the tests in the repo's own instructions"]) {
              assert(text.includes(part), `the confirmation has no "${part}": ${text}`);
            }
            await button(ask, 'Add').click();
            await button(await rulesOffer(ctx), 'Not Now').click();
            const added = 'Added reviewer.md and orchestrator.md';
            await waitFor('the files to be told', async () => (await toastText(ctx)).includes(added), 10_000);
            assert(JSON.stringify(agentFiles(repo)) === JSON.stringify(FILES), `the repo has ${agentFiles(repo)}`);
            assert(readFileSync(path.join(agentsDir(repo), 'worker.md'), 'utf8') === mine, 'the worker.md that was there has changed');
            assert(readFileSync(path.join(agentsDir(repo), 'reviewer.md'), 'utf8').includes('not set here'), 'the empty test command was filled in');
            assert(!existsSync(settingsFile(repo)), 'Not Now wrote the rules');
            // Again, with all three there: it says so, and offers only the rules.
            await add();
            const again = await rulesOffer(ctx);
            assert((await again.innerText()).includes('Nothing was added: the agents are there already.'), await again.innerText());
            await ctx.page.keyboard.press('Escape');
            await waitFor('it to say that all three are there', async () => (await toastText(ctx)).includes('so nothing was added'), 10_000);
            assert(!existsSync(settingsFile(repo)), 'Escape wrote the rules');
            assert(!(await widget(ctx).isVisible()), 'it went on to ask');
          },
          { files: { 'worker.md': mine }, remote: true },
        );
      },
    },
    {
      name: 'vault-agents-cancel',
      prompt: 'E2E vault agents cancel',
      async run(ctx) {
        await withRepo(ctx, async ({ repo }) => {
          const nothing = async (where) => {
            await waitFor(`${where} to close`, async () => !(await widget(ctx).isVisible()) && !(await ctx.page.locator('.monaco-dialog-box').count()), 5_000);
            await new Promise((r) => setTimeout(r, 500));
            assert(!agentFiles(repo).length && !existsSync(settingsFile(repo)) && !settings(ctx)[PROJECTS].DEMO.agent, `leaving ${where} wrote something: ${agentFiles(repo)}`);
          };
          await runCommand(ctx, COMMAND);
          await (await box(ctx, 'Add Agents to a Repo: folder')).press('Escape');
          await nothing('the folder picker');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, repo);
          await (await box(ctx, WAY)).press('Escape');
          await nothing('the way of working');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, repo);
          await takeFirst(ctx, WAY, 'Local branches');
          await (await box(ctx, LIVE)).press('Escape');
          await nothing('the live systems');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, repo);
          await takeFirst(ctx, WAY, 'Local branches');
          await takeFirst(ctx, LIVE, 'Ask before each change');
          const commands = await box(ctx, COMMANDS);
          await commands.fill('psql');
          await commands.press('Escape');
          await nothing('the commands');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, repo);
          await take(ctx, WAY, 'Pull requests');
          await (await box(ctx, 'base branch')).press('Escape');
          await nothing('the base branch');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, repo);
          await take(ctx, WAY, 'Pull requests');
          await (await box(ctx, 'base branch')).press('Enter');
          await (await box(ctx, 'test command')).press('Enter');
          await button(await modal(ctx, 'Add agents for DEMO to'), 'Cancel').click();
          await nothing('the confirmation');
        });
      },
    },
    {
      name: 'vault-agents-tailor',
      prompt: 'E2E vault agents tailor',
      async run(ctx) {
        const files = Object.fromEntries(FILES.map((f) => [f, shippedRole(path.basename(f, '.md'))]));
        await withRepo(
          ctx,
          async ({ repo }) => {
            const bare = path.join(path.dirname(repo), 'no-agents');
            mkdirSync(bare);
            await withSetting(ctx, PROJECTS, { DEMO: { folder: repo }, OTHER: { folder: bare } }, async () => {
              const since = markNow(ctx);
              await runCommand(ctx, TAILOR);
              await pickFolder(ctx, bare, 'Tailor Agents with Claude');
              const refused = await modal(ctx, "can't be used");
              const why = await refused.innerText();
              assert(why.includes('There are no agents to tailor') && why.includes('Nothing was changed.'), why);
              assert(await button(refused, 'Add Agents…').count(), `no button to add agents: ${why}`);
              await button(refused, 'Pick Another Folder').click();
              await pickFolder(ctx, repo, 'Tailor Agents with Claude');
              const { frame, text } = await tailorTab(ctx, since);
              assert(text.includes('`worker.md`, `reviewer.md` and `orchestrator.md`'), text);
              await ctx.page.locator('.tabs-container .tab', { hasText: 'Tailor agents: demo-repo' }).first().waitFor({ state: 'visible', timeout: 5_000 });
              await frame.press('#composer-input', 'Enter');
              const { args, session } = await waitFor('the stand-in to start', () => eventsSince(ctx, since).find((e) => e.event === 'start'), 20_000);
              assert(!args.includes('--agent'), `it started with ${args.join(' ')}`);
              const log = await waitFor('its log', () => eventsSince(ctx, since).find((e) => e.event === 'log-created' && e.session === session), 20_000);
              assert(path.basename(path.dirname(log.file)).toLowerCase() === projectDirName(repo).toLowerCase(), `it started in another folder: its log is ${log.file}`);
              assert(args[args.indexOf('--name') + 1] === 'Tailor agents: demo-repo', `its name is ${args[args.indexOf('--name') + 1]}`);
              const turn = await waitFor('the message to arrive', () => eventsSince(ctx, since).find((e) => e.event === 'turn-start' && e.session === session), 20_000);
              assert(turn.text === text, `it got ${turn.text}`);
              // SessionsAI itself has written nothing.
              for (const f of FILES) assert(readFileSync(path.join(agentsDir(repo), f), 'utf8') === files[f], `${f} was changed`);
              assert(claudeFolder(bare) === 'none', `the folder without agents has ${claudeFolder(bare)}`);
            });
          },
          { files },
        );
      },
    },
    {
      name: 'vault-agents-tailor-changeover',
      prompt: 'E2E vault agents tailor changeover',
      async run(ctx) {
        const files = Object.fromEntries(FILES.map((f) => [f, olderRole(f)]));
        files['worker.md'] = files['worker.md'].replace('## Your branch', 'Never touch `archive/`.\n\n## Your branch');
        await withRepo(
          ctx,
          async ({ repo }) => {
            const since = markNow(ctx);
            const beside = path.join(repo, '.claude', 'agents-new');
            const old = () => FILES.every((f) => readFileSync(path.join(agentsDir(repo), f), 'utf8') === files[f]) && agentFiles(repo).length === 3;
            await fromMenu(ctx, TAILOR);
            await pickFolder(ctx, repo, 'Tailor Agents with Claude');
            await takeFirst(ctx, WAY, 'Local branches');
            await takeFirst(ctx, LIVE, 'Ask before each change');
            const base = await box(ctx, 'base branch');
            assert((await base.inputValue()) === 'main', `the base branch is ${await base.inputValue()}`);
            await base.press('Enter');
            const tests = await box(ctx, 'test command');
            assert((await tests.inputValue()) === 'npm test', `the test command is ${await tests.inputValue()}`);
            await tests.press('Enter');
            const ask = await modal(ctx, 'Write new agents for DEMO beside the old ones in');
            const text = await ask.innerText();
            for (const part of [`${path.join('.claude', 'agents-new')}: worker.md, reviewer.md and orchestrator.md (new)`, path.join('agents-new', 'template-1'), 'stay in use and are not changed now', 'Local branches. Each item gets a branch from main', "don't commit them"]) {
              assert(text.includes(part), `the confirmation has no "${part}": ${text}`);
            }
            assert(!existsSync(beside), 'something was written before Write and Start');
            await button(ask, 'Write and Start').click();
            const { text: prompt } = await tailorTab(ctx, since, 'The agents in `.claude/agents/` are of an older kind');
            for (const part of ['In `.claude/agents-new/template-1/` is the older kind', 'They are in `.claude/agents-new/`: `worker.md`, `reviewer.md` and `orchestrator.md`.']) assert(prompt.includes(part), `the message has no "${part}": ${prompt}`);
            const written = () => readdirSync(beside, { recursive: true }).map(String).sort().join(', ');
            const six = [...FILES, 'template-1', ...FILES.map((f) => path.join('template-1', f))].sort().join(', ');
            assert(written() === six, `agents-new has ${written()}`);
            for (const f of FILES) {
              assert(readFileSync(path.join(beside, f), 'utf8').includes('**Local branches.**'), `the new ${f} has another way of working`);
              assert(readFileSync(path.join(beside, 'template-1', f), 'utf8') === olderRole(f), `the older ${f} is not as it was written`);
            }
            assert(old(), 'the agents in use were changed');

            // Again: it goes on with what is there, and asks nothing else.
            const tabs = ctx.page.locator('.tabs-container .tab', { hasText: 'Tailor agents: demo-repo' });
            assert((await tabs.count()) === 1, `there are ${await tabs.count()} tabs`);
            await fromMenu(ctx, TAILOR);
            await pickFolder(ctx, repo, 'Tailor Agents with Claude');
            const again = await modal(ctx, 'Go on with the new agents in');
            const detail = await again.innerText();
            for (const part of ["the vault's project DEMO", 'Local branches', 'nothing is written']) assert(detail.includes(part), `the question has no "${part}": ${detail}`);
            await button(again, 'Go On').click();
            await waitFor('a second tab', async () => (await tabs.count()) === 2, 10_000);
            assert(written() === six && old(), 'going on changed a file');
          },
          { files },
        );
      },
    },
    {
      name: 'vault-agents-add-project',
      prompt: 'E2E vault agents add project',
      async run(ctx) {
        await withSimpleDialog(ctx, () =>
          withRepo(ctx, async ({ repo, vault }) => {
            const shop = secondRepo(repo);
            const { DEMO } = settings(ctx)[PROJECTS];

            await fromMenu(ctx, ADD_PROJECT);
            // A label that starts with an icon has a space there.
            const folders = (await rows(ctx, 'Add a Project: folder')).map((r) => r.trim());
            assert(folders.length === 3 && folders[0] === path.basename(ctx.s.work) && folders[1].startsWith('Choose a folder') && folders[2] === 'No folder yet', `the rows are ${folders}`);
            const first = await widget(ctx).locator('.quick-input-list .monaco-list-row').first().innerText();
            assert(first.replace(/\u00a0/g, ' ').includes('no project uses it'), `the first row is ${first}`);
            await take(ctx, 'Add a Project: folder', 'Choose a folder');
            const title = widget(ctx).locator('.quick-input-title').first();
            await waitFor('the folder dialog', async () => (await widget(ctx).isVisible()) && (await title.innerText()) === 'Add a Project', 15_000);
            await chooseIn(ctx, await box(ctx, 'Add a Project'), shop);

            const name = await box(ctx, 'Add a Project: name');
            assert((await name.inputValue()) === 'web-shop', `the name is ${await name.inputValue()}`);
            await name.press('Enter');
            const key = await box(ctx, 'Add a Project: key');
            assert((await key.inputValue()) === 'WS', `the key is ${await key.inputValue()}`);
            await key.fill('demo');
            const said = widget(ctx).locator('.quick-input-message');
            await waitFor('it to refuse DEMO', async () => (await said.innerText()).includes('DEMO is taken by the project "Demo work".'), 5_000);
            await key.fill('shop');
            await waitFor('the refusal to go', async () => !(await said.innerText()).includes('is taken'), 5_000);
            await key.press('Enter');
            const ask = await modal(ctx, 'Add the project SHOP to the agent vault?');
            const text = await ask.innerText();
            for (const part of ['The project SHOP, "web-shop", in', 'saved in the claudeSessions.agentVault.projects setting', 'the project stays']) assert(text.includes(part), `the confirmation has no "${part}": ${text}`);
            const file = path.join(vault, 'projects', 'SHOP.md');
            assert(!existsSync(file) && !settings(ctx)[PROJECTS].SHOP, 'something was written before Add Project');
            await button(ask, 'Add Project').click();

            // Add Agents, with neither the project nor the folder asked for.
            await takeFirst(ctx, WAY, 'Local branches');
            assert(existsSync(file) && readFileSync(file, 'utf8').includes('web-shop'), `the vault has ${readdirSync(path.dirname(file))}`);
            const saved = await waitFor('the folder to be saved', () => settings(ctx)[PROJECTS].SHOP, 10_000);
            assert(same(saved.folder, shop) && !saved.agent, `the setting is ${JSON.stringify(saved)}`);
            await take(ctx, LIVE, "Leave it to Claude Code's permission mode");
            await (await box(ctx, 'base branch')).press('Enter');
            await (await box(ctx, 'test command')).press('Enter');
            const agents = await modal(ctx, 'Add agents for SHOP to');
            assert((await agents.innerText()).includes('Add also saves this for SHOP: Start a Worker starts its workers in this repo as worker.'), await agents.innerText());
            assert(!agentFiles(shop).length, 'something was written before Add');
            await button(agents, 'Add').click();
            await button(await rulesOffer(ctx), 'Not Now').click();
            const toast = ctx.page.locator('.notification-toast', { hasText: 'Added worker.md, reviewer.md and orchestrator.md' });
            await toast.waitFor({ state: 'visible', timeout: 10_000 });
            assert((await toast.innerText()).includes("To plan SHOP's work, start a session in that folder as orchestrator.") && !(await button(toast, "Use for SHOP's Workers").count()), await toast.innerText());
            assert(JSON.stringify(agentFiles(shop)) === JSON.stringify(FILES) && !agentFiles(repo).length, `the repos have ${agentFiles(shop)} and ${agentFiles(repo)}`);
            for (const f of FILES) assert(readFileSync(path.join(agentsDir(shop), f), 'utf8').includes('`SHOP` project of the agent vault'), `${f} has another key`);
            await waitFor('the worker to be saved', () => settings(ctx)[PROJECTS].SHOP.agent === 'worker', 10_000);
            assert(JSON.stringify(settings(ctx)[PROJECTS].DEMO) === JSON.stringify(DEMO), `DEMO's entry is ${JSON.stringify(settings(ctx)[PROJECTS].DEMO)}`);
          }),
        );
      },
    },
    {
      name: 'vault-agents-second-repo',
      prompt: 'E2E vault agents second repo',
      async run(ctx) {
        const files = Object.fromEntries(FILES.map((f) => [f, olderRole(f)]));
        await withSimpleDialog(ctx, () =>
          withRepo(
            ctx,
            async ({ repo, vault }) => {
              const shop = secondRepo(repo);
              const { DEMO } = settings(ctx)[PROJECTS];
              const project = path.join(vault, 'projects', 'WS.md');

              await runCommand(ctx, COMMAND);
              const folders = await wholeRows(ctx, 'Add Agents to a Repo: folder');
              assert(folders.length === 3 && folders[0].startsWith(path.basename(ctx.s.work)) && folders[0].includes('no project uses it'), `the window's folder is not first, as one no project uses: ${folders}`);
              assert(folders[1].startsWith('demo-repo') && folders[1].includes('the folder of DEMO') && folders[2].startsWith('Choose a folder'), `the rows are ${folders}`);
              await take(ctx, 'Add Agents to a Repo: folder', 'Choose a folder');
              const title = widget(ctx).locator('.quick-input-title').first();
              await waitFor('the folder dialog', async () => (await widget(ctx).isVisible()) && (await title.innerText()) === 'Add Agents to a Repo', 15_000);
              await chooseIn(ctx, await box(ctx, 'Add Agents to a Repo'), shop);

              // The vault has one project, and this isn't its folder: a new one is what Enter takes.
              const whose = await wholeRows(ctx, 'Add Agents to a Repo: project');
              assert(whose.length === 2 && whose[1].startsWith('DEMO') && whose[1].toLowerCase().includes(`its folder is ${repo}`.toLowerCase()), `the rows are ${whose}`);
              assert((await (await box(ctx, 'Add Agents to a Repo: project')).getAttribute('placeholder')) === 'Whose agents go in web-shop? No project uses this folder yet.', 'the question has another text');
              await takeFirst(ctx, 'Add Agents to a Repo: project', 'New project for this folder…');
              const name = await box(ctx, 'Add a Project: name');
              assert((await name.inputValue()) === 'web-shop', `the name is ${await name.inputValue()}`);
              await name.press('Enter');
              const key = await box(ctx, 'Add a Project: key');
              assert((await key.inputValue()) === 'WS', `the key is ${await key.inputValue()}`);
              await key.press('Enter');
              const ask = await modal(ctx, 'Add the project WS to the agent vault?');
              assert(!existsSync(project) && !settings(ctx)[PROJECTS].WS && !agentFiles(shop).length, 'something was written before Add Project');
              await button(ask, 'Add Project').click();

              await takeFirst(ctx, WAY, 'Local branches');
              assert(existsSync(project), `the vault has ${readdirSync(path.dirname(project))}`);
              await take(ctx, LIVE, "Leave it to Claude Code's permission mode");
              await (await box(ctx, 'base branch')).press('Enter');
              await (await box(ctx, 'test command')).press('Enter');
              const agents = await modal(ctx, 'Add agents for WS to');
              assert(!(await agents.innerText()).includes('DEMO'), await agents.innerText());
              await button(agents, 'Add').click();
              await button(await rulesOffer(ctx), 'Not Now').click();
              await ctx.page.locator('.notification-toast', { hasText: 'Added worker.md, reviewer.md and orchestrator.md' }).waitFor({ state: 'visible', timeout: 10_000 });
              for (const f of FILES) {
                assert(readFileSync(path.join(agentsDir(shop), f), 'utf8').includes('`WS` project of the agent vault'), `${f} has another key`);
                assert(readFileSync(path.join(agentsDir(repo), f), 'utf8') === files[f], `the first repo's ${f} was changed`);
              }
              const saved = await waitFor('the worker to be saved', () => (settings(ctx)[PROJECTS].WS?.agent ? settings(ctx)[PROJECTS].WS : null), 10_000);
              assert(same(saved.folder, shop) && saved.agent === 'worker', `the setting is ${JSON.stringify(saved)}`);
              assert(JSON.stringify(settings(ctx)[PROJECTS].DEMO) === JSON.stringify(DEMO), `DEMO's entry is ${JSON.stringify(settings(ctx)[PROJECTS].DEMO)}`);
            },
            { files },
          ),
        );
      },
    },
    {
      name: 'vault-agents-move-workers',
      prompt: 'E2E vault agents move workers',
      async run(ctx) {
        const files = Object.fromEntries(FILES.map((f) => [f, olderRole(f)]));
        await withSimpleDialog(ctx, () =>
          withRepo(
            ctx,
            async ({ repo }) => {
              const shop = secondRepo(repo);
              const before = JSON.stringify(settings(ctx)[PROJECTS]);
              const has = (text, ...parts) => parts.forEach((p) => assert(text.toLowerCase().includes(p.toLowerCase()), `no "${p}": ${text}`));
              /** Picks `folder` in the folder dialog. */
              const choose = async (folder) => {
                await take(ctx, 'Add Agents to a Repo: folder', 'Choose a folder');
                const title = widget(ctx).locator('.quick-input-title').first();
                await waitFor('the folder dialog', async () => (await widget(ctx).isVisible()) && (await title.innerText()) === 'Add Agents to a Repo', 15_000);
                await chooseIn(ctx, await box(ctx, 'Add Agents to a Repo'), folder);
              };
              /** Clicks Move DEMO's Workers Here… in the message that has `text`, and gives the question. */
              const move = async (text, from, to) => {
                const toast = ctx.page.locator('.notification-toast', { hasText: text });
                await toast.waitFor({ state: 'visible', timeout: 10_000 });
                assert(!(await button(toast, "Use for DEMO's Workers").count()), await toast.innerText());
                await button(toast, "Move DEMO's Workers Here…").click();
                const ask = await modal(ctx, "Move DEMO's workers from");
                has(await ask.innerText(), `from ${from} to ${to}?`, `Agents in ${from} stay there as they are. To move the workers back, run Add Agents to a Repo… for that folder`);
                return ask;
              };
              /** The command on `folder`, which has DEMO's agents already but is not its folder, which is `other`. */
              const again = async (folder, other) => {
                await choose(folder);
                const go = await modal(ctx, 'has the agents of DEMO, whose folder is');
                has(await go.innerText(), other);
                await button(go, 'Go On for DEMO').click();
                await button(await modal(ctx, 'Also have Claude Code and Copilot CLI ask before'), 'Not Now').click();
                return move(`${path.basename(folder)}${path.sep}.claude${path.sep}agents already has`, other, folder);
              };
              const saved = (folder) => waitFor('the move to be saved', () => ((e) => e.agent === 'worker' && same(e.folder, folder))(settings(ctx)[PROJECTS].DEMO), 10_000);

              await runCommand(ctx, COMMAND);
              await choose(shop);
              await take(ctx, 'Add Agents to a Repo: project', 'DEMO');
              await takeFirst(ctx, WAY, 'Local branches');
              await take(ctx, LIVE, "Leave it to Claude Code's permission mode");
              await (await box(ctx, 'base branch')).press('Enter');
              await (await box(ctx, 'test command')).press('Enter');
              const agents = await modal(ctx, 'Add agents for DEMO to');
              has(await agents.innerText(), `DEMO's folder is ${repo}. Its workers go on starting there.`);
              await button(agents, 'Add').click();
              await button(await rulesOffer(ctx), 'Not Now').click();
              await button(await move('Added worker.md, reviewer.md and orchestrator.md', repo, shop), 'Cancel').click();
              await ctx.page.locator('.notification-toast', { hasText: "Nothing was changed: DEMO's workers go on starting in" }).waitFor({ state: 'visible', timeout: 10_000 });
              await new Promise((r) => setTimeout(r, 500));
              assert(JSON.stringify(settings(ctx)[PROJECTS]) === before, `Cancel changed ${before} to ${JSON.stringify(settings(ctx)[PROJECTS])}`);

              // With the agents there now, the same offer. Then the way back, in the first repo.
              await fromMenu(ctx, COMMAND);
              await button(await again(shop, repo), 'Move Here').click();
              await saved(shop);
              await runCommand(ctx, COMMAND);
              await button(await again(repo, shop), 'Move Here').click();
              await saved(repo);
              for (const f of FILES) assert(readFileSync(path.join(agentsDir(repo), f), 'utf8') === files[f], `the first repo's ${f} was changed`);
            },
            { files },
          ),
        );
      },
    },
    {
      name: 'vault-agents-add-project-cancel',
      prompt: 'E2E vault agents add project cancel',
      async run(ctx) {
        await withRepo(ctx, async ({ vault }) => {
          const now = () => JSON.stringify([readdirSync(path.join(vault, 'projects')), settings(ctx)[PROJECTS]]);
          const before = now();
          const nothing = async (where) => {
            await waitFor(`${where} to close`, async () => !(await widget(ctx).isVisible()) && !(await ctx.page.locator('.monaco-dialog-box').count()), 5_000);
            await new Promise((r) => setTimeout(r, 500));
            assert(now() === before, `leaving ${where} changed ${before} to ${now()}`);
          };
          const start = async () => {
            await runCommand(ctx, ADD_PROJECT);
            return box(ctx, 'Add a Project: folder');
          };
          const enter = async (title) => (await box(ctx, `Add a Project: ${title}`)).press('Enter');
          await (await start()).press('Escape');
          await nothing('the folder picker');
          await start();
          await enter('folder');
          await (await box(ctx, 'Add a Project: name')).press('Escape');
          await nothing('the name');
          await start();
          await enter('folder');
          await enter('name');
          await (await box(ctx, 'Add a Project: key')).press('Escape');
          await nothing('the key');
          await start();
          await enter('folder');
          await enter('name');
          const key = await box(ctx, 'Add a Project: key');
          await key.fill('new');
          await key.press('Enter');
          await button(await modal(ctx, 'Add the project NEW to the agent vault?'), 'Cancel').click();
          await nothing('the confirmation');
        });
      },
    },
    {
      name: 'vault-agents-refused',
      prompt: 'E2E vault agents refused',
      async run(ctx) {
        await withRepo(
          ctx,
          async ({ vault }) => {
            const before = claudeFolder(vault);
            await runCommand(ctx, COMMAND);
            await pickFolder(ctx, vault);
            const refused = await modal(ctx, "can't be used");
            assert((await refused.innerText()).includes('It is an agent vault'), await refused.innerText());
            assert((await refused.innerText()).includes('Nothing was changed.'), 'the refusal does not say nothing was changed');
            await button(refused, 'Pick Another Folder').click();
            await pickFolder(ctx, vault);
            await button(await modal(ctx, "can't be used"), 'Cancel').click();
            await waitFor('it to end', async () => !(await widget(ctx).isVisible()) && !(await ctx.page.locator('.monaco-dialog-box').count()), 5_000);
            assert(claudeFolder(vault) === before, `the .claude folder in ${vault} was ${before} and is now ${claudeFolder(vault)}`);
          },
          { folder: 'vault' },
        );
      },
    },
  ],
};
