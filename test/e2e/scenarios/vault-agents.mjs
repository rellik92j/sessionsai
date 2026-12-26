// The vault-agents area: SessionsAI: Add Agents to a Repo… (SA-500), from the palette and from the Agent Vault view's …
// menu, and a worker started as the new agent. Each scenario has a vault and a repo of its own in the sandbox, and the
// repo is the project's saved folder, so it is the first row of the folder picker. See docs/dev/e2e.md.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { assert, clickMenuItem, events, modal, ROOT, waitFor } from '../harness.mjs';
import { withSetting } from './resume.mjs';
import { assertWorktree, clickStart, eventsSince, markNow, removeOtherVault, runCommand, toastText, vaultHeader, vaultView } from './vault.mjs';

const { VaultService } = createRequire(import.meta.url)(path.join(ROOT, 'vendor', 'vault', 'host.cjs'));
const COMMAND = 'Add Agents to a Repo…';
const PROJECTS = 'agentVault.projects';
const FILES = ['orchestrator.md', 'reviewer.md', 'worker.md'];
/** What a repo with a package.json is offered. */
const RULES = ['gh pr merge', 'gh release create', 'npm publish'].flatMap((c) => [`Bash(${c} *)`, `PowerShell(${c} *)`]);

const settings = (ctx) => events(ctx.s).filter((e) => e.event === 'settings').at(-1).values;
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
const agentsDir = (repo) => path.join(repo, '.claude', 'agents');
const settingsFile = (repo) => path.join(repo, '.claude', 'settings.json');
/** The box that offers the rules that ask before a merge, release or publish (SA-600). */
const rulesOffer = (ctx) => modal(ctx, 'Also have Claude Code ask before a merge, release or publish?');
const agentFiles = (repo) => (existsSync(agentsDir(repo)) ? readdirSync(agentsDir(repo)).sort() : []);
/** What is in `dir`'s `.claude`, or that there is none: an earlier scenario can leave an empty one in the work folder. */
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
/** Picks the row of `folder` in the folder picker. */
async function pickFolder(ctx, folder) {
  await box(ctx, 'Add Agents to a Repo: folder');
  await widget(ctx).locator('.quick-input-list .monaco-list-row', { hasText: path.basename(folder) }).first().click();
}

/**
 * Runs `fn({ repo, vault, frame })` with a vault of one project and one ready item, DEMO-1, given to sessions, and a repo
 * with one commit, the project's saved folder unless `folder` is another. `files` are added to the repo, uncommitted.
 */
async function withRepo(ctx, fn, { files = {}, folder } = {}) {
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
  writeFileSync(path.join(repo, 'package.json'), '{ "scripts": { "test": "node --test" } }\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'synthetic');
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
          const base = await box(ctx, 'base branch');
          assert((await base.inputValue()) === 'main', `the base branch is ${await base.inputValue()}`);
          await base.press('Enter');
          const tests = await box(ctx, 'test command');
          assert((await tests.inputValue()) === 'npm test', `the test command is ${await tests.inputValue()}`);
          await tests.press('Enter');
          const ask = await modal(ctx, 'Add agents for DEMO to');
          const text = await ask.innerText();
          for (const part of [...FILES.map((f) => `${path.join('.claude', 'agents', f)} (new)`), 'project DEMO, start from the branch main, and test with npm test', 'Git will show the new files', 'no remote']) {
            assert(text.includes(part), `the confirmation has no "${part}": ${text}`);
          }
          assert(!agentFiles(repo).length, 'something was written before Add');
          await button(ask, 'Add').click();
          const offer = await rulesOffer(ctx);
          const rules = await offer.innerText();
          for (const part of ['The agents are added.', `${path.join('demo-repo', '.claude', 'settings.json')} (new file)`, ...RULES, 'Git will show it as a new file', 'written another way gets past them']) {
            assert(rules.includes(part), `the offer has no "${part}": ${rules}`);
          }
          assert(JSON.stringify(agentFiles(repo)) === JSON.stringify(FILES), `the repo has ${agentFiles(repo)}`);
          assert(!existsSync(settingsFile(repo)), 'the rules were written before Add Rules');
          await button(offer, 'Add Rules').click();
          const toast = ctx.page.locator('.notification-toast', { hasText: 'Added worker.md, reviewer.md and orchestrator.md' });
          await toast.waitFor({ state: 'visible', timeout: 10_000 });
          assert((await toast.innerText()).includes('Added 6 rules to'), `the message doesn't say the rules were added: ${await toast.innerText()}`);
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
        });
      },
    },
    {
      name: 'vault-agents-existing-kept',
      prompt: 'E2E vault agents existing kept',
      async run(ctx) {
        await withRepo(
          ctx,
          async ({ repo }) => {
            const header = vaultHeader(ctx);
            const fromMenu = async () => {
              await header.hover();
              await header.locator('.codicon-toolbar-more').click();
              await clickMenuItem(ctx.page.locator('.monaco-menu .action-item', { hasText: COMMAND }).first(), { what: COMMAND });
              await pickFolder(ctx, repo);
            };
            await fromMenu();
            await (await box(ctx, 'base branch')).press('Enter');
            const tests = await box(ctx, 'test command');
            await tests.fill('');
            await tests.press('Enter');
            const ask = await modal(ctx, 'Add agents for DEMO to');
            const text = await ask.innerText();
            for (const part of ['worker.md (already there, stays as it is)', 'reviewer.md (new)', 'The worker.md that is there holds no agent named worker', "look for the tests in the repo's own instructions"]) {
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
            await fromMenu();
            const again = await rulesOffer(ctx);
            assert((await again.innerText()).includes('Nothing was added: the agents are there already.'), await again.innerText());
            await ctx.page.keyboard.press('Escape');
            await waitFor('it to say that all three are there', async () => (await toastText(ctx)).includes('so nothing was added'), 10_000);
            assert(!existsSync(settingsFile(repo)), 'Escape wrote the rules');
            assert(!(await widget(ctx).isVisible()), 'it went on to ask');
          },
          { files: { 'worker.md': mine } },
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
          await (await box(ctx, 'base branch')).press('Escape');
          await nothing('the base branch');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, repo);
          await (await box(ctx, 'base branch')).press('Enter');
          await (await box(ctx, 'test command')).press('Enter');
          await button(await modal(ctx, 'Add agents for DEMO to'), 'Cancel').click();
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
            const { work } = ctx.s;
            const before = new Map([vault, work].map((dir) => [dir, claudeFolder(dir)]));
            await runCommand(ctx, COMMAND);
            await pickFolder(ctx, vault);
            const refused = await modal(ctx, "can't be used");
            assert((await refused.innerText()).includes('It is an agent vault'), await refused.innerText());
            await button(refused, 'Pick Another Folder').click();
            // The window's own folder, which is in no repo.
            await pickFolder(ctx, work);
            const second = await modal(ctx, 'It is in no Git repository');
            assert((await second.innerText()).includes('Nothing was changed.'), 'the refusal does not say nothing was changed');
            await button(second, 'Cancel').click();
            await waitFor('it to end', async () => !(await widget(ctx).isVisible()) && !(await ctx.page.locator('.monaco-dialog-box').count()), 5_000);
            for (const [dir, was] of before) assert(claudeFolder(dir) === was, `the .claude folder in ${dir} was ${was} and is now ${claudeFolder(dir)}`);
          },
          { folder: 'vault' },
        );
      },
    },
  ],
};
