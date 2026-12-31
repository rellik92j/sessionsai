// The vault-create area: SessionsAI: Create Agent Vault… (SA-499), from the Agent Vault view's button and from the
// palette. Every vault is made in the sandbox, and the folder and giveToSessions settings are taken away afterwards.
// Kept out of the vault area, whose scenarios all start from its seeded vault. See docs/dev/e2e.md.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assert, events, frameWith, modal, waitFor } from '../harness.mjs';
import { withSetting } from './resume.mjs';
import { removeOtherVault, runCommand, toastText, vaultView } from './vault.mjs';

const FOLDER = 'agentVault.folder';
const GIVE = 'agentVault.giveToSessions';
const COMMAND = 'Create Agent Vault…';

const settings = (ctx) => events(ctx.s).filter((e) => e.event === 'settings').at(-1).values;
/** VS Code gives a picked folder with a lower-case drive letter. */
const same = (a, b) => typeof a === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const click = (box, label) => box.locator('.monaco-button', { hasText: new RegExp(`^${label}$`) }).click();

/**
 * Runs `fn` with VS Code's folder dialog drawn in the page (`files.simpleDialog.enable`), where the runner can reach it.
 * The stub reports only SessionsAI's settings, so `fn` first writes one of those: once that is read, both are.
 */
export async function withSimpleDialog(ctx, fn) {
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const simple = (on) => {
    const { 'files.simpleDialog.enable': _, ...rest } = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify(on ? { ...rest, 'files.simpleDialog.enable': true } : rest, null, 2));
  };
  simple(true);
  try {
    await fn();
  } finally {
    simple(false);
  }
}

/** Runs `fn(dir)` with an empty folder of its own in the sandbox, no vault set, and the folder dialog in the page. */
async function withFolder(ctx, fn) {
  const dir = mkdtempSync(path.join(ctx.s.dir, 'new-vault-'));
  try {
    await withSimpleDialog(ctx, () => withSetting(ctx, 'agentVault.commentAuthor', 'e2e', () => withSetting(ctx, GIVE, undefined, () => withSetting(ctx, FOLDER, undefined, () => fn(dir)))));
  } finally {
    await removeOtherVault(dir);
  }
}

const widget = (ctx) => ctx.page.locator('.quick-input-widget');

/** The input of the box (or the folder dialog) whose title has `title`. */
async function box(ctx, title) {
  await waitFor(`the box "${title}"`, async () => (await widget(ctx).isVisible()) && ((await widget(ctx).locator('.quick-input-title').first().innerText()) || '').includes(title), 15_000);
  return widget(ctx).locator('.quick-input-box input').first();
}
const folderDialog = (ctx) => box(ctx, 'Create Agent Vault: pick an empty folder');

const pickFolder = async (ctx, dir) => chooseIn(ctx, await folderDialog(ctx), dir);

/** Takes `dir` in the open folder dialog, whose box is `input`. */
export async function chooseIn(ctx, input, dir) {
  await input.fill(dir + path.sep);
  // The dialog reads the folder it is given before it takes it.
  await waitFor('the dialog to be in the folder', async () => (await input.inputValue()).toLowerCase() === (dir + path.sep).toLowerCase() && !(await widget(ctx).locator('.monaco-progress-container.active').count()), 5_000);
  await widget(ctx).locator('.monaco-button', { hasText: 'Choose Folder' }).click();
}

async function answer(ctx, title, text) {
  const input = await box(ctx, title);
  if (text !== undefined) await input.fill(text);
  await input.press('Enter');
}

/** Waits for the folder setting to name `dir`. */
const folderSet = (ctx, dir) => waitFor(`the folder setting to be ${dir}`, () => same(settings(ctx)[FOLDER], dir), 30_000);

export default {
  name: 'vault-create',
  scenarios: [
    {
      name: 'vault-create-from-view',
      prompt: 'E2E vault create from view',
      async run(ctx) {
        await withFolder(ctx, async (dir) => {
          const frame = await vaultView(ctx);
          await frame.click('[data-action="createVault"]');
          await pickFolder(ctx, dir);
          await answer(ctx, 'first project', 'New Demo');
          const key = await box(ctx, 'project key');
          assert((await key.inputValue()) === 'ND', `the suggested key is ${await key.inputValue()}`);
          await answer(ctx, 'project key', 'demo');
          const ask = await modal(ctx, 'Create an agent vault in');
          const text = await ask.innerText();
          for (const part of ['PROTOCOL.md', 'DEMO, "New Demo"', 'A Git repository that keeps a history', 'keeps no history']) assert(text.includes(part), `the confirmation has no "${part}": ${text}`);
          assert(readdirSync(dir).length === 0 && !settings(ctx)[FOLDER], 'something was made before Create');
          await click(ask, 'Create');
          // A machine with no Git name is asked for one.
          if (text.includes('no name and email set')) {
            await answer(ctx, 'history', 'E2E Person');
            await answer(ctx, 'history', 'e2e@example.com');
          }
          await folderSet(ctx, dir);
          assert(existsSync(path.join(dir, 'PROTOCOL.md')) && existsSync(path.join(dir, 'projects', 'DEMO.md')), `the vault has ${readdirSync(dir)}`);
          assert(git(dir, 'log', '--format=%s') === 'Turn on history' && git(dir, 'status', '--porcelain') === '', 'the vault is not in one commit');
          await waitFor('the view to show the new vault', () => vaultView(ctx).then((f) => f.isVisible('#q')), 20_000);
          const toast = ctx.page.locator('.notification-toast', { hasText: 'is ready. Give it to the Claude Code' });
          await toast.waitFor({ state: 'visible', timeout: 10_000 });
          assert(settings(ctx)[GIVE] === undefined, 'giveToSessions was turned on without a click');
          await click(toast, 'Turn On');
          await waitFor('giveToSessions to be on', () => settings(ctx)[GIVE] === true, 10_000);
          // Then the agents (SA-500): the folder, and for a project just made not whose agents they are (SA-833).
          const agents = ctx.page.locator('.notification-toast', { hasText: 'add agents that work from it to a repo' });
          await agents.waitFor({ state: 'visible', timeout: 10_000 });
          await click(agents, 'Add Agents…');
          await (await box(ctx, 'Add Agents to a Repo: folder')).press('Enter');
          await (await box(ctx, 'Add Agents to a Repo: how work is done')).press('Escape');
        });
      },
    },
    {
      name: 'vault-create-palette-non-empty',
      prompt: 'E2E vault create palette non-empty',
      async run(ctx) {
        await withFolder(ctx, async (dir) => {
          writeFileSync(path.join(dir, 'mine.txt'), 'synthetic');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, dir);
          const root = path.join(dir, 'agent-vault');
          const files = await modal(ctx, 'already has files in it');
          assert((await files.innerText()).toLowerCase().includes(root.toLowerCase()), 'the new folder is not named');
          await click(files, 'Use a New Folder');
          await answer(ctx, 'first project', 'Demo');
          await answer(ctx, 'project key');
          await click(await modal(ctx, 'Create an agent vault in'), 'Create Without History');
          await folderSet(ctx, root);
          assert(JSON.stringify(readdirSync(dir).sort()) === '["agent-vault","mine.txt"]' && readFileSync(path.join(dir, 'mine.txt'), 'utf8') === 'synthetic', `the folder has ${readdirSync(dir)}`);
          assert(existsSync(path.join(root, 'projects', 'DEMO.md')) && !existsSync(path.join(root, '.git')), `the vault has ${readdirSync(root)}`);
        });
      },
    },
    {
      name: 'vault-create-cancel',
      prompt: 'E2E vault create cancel',
      async run(ctx) {
        await withFolder(ctx, async (dir) => {
          const nothing = async (where) => {
            await waitFor(`${where} to close`, async () => !(await widget(ctx).isVisible()) && !(await ctx.page.locator('.monaco-dialog-box').count()), 5_000);
            await new Promise((r) => setTimeout(r, 500));
            assert(readdirSync(dir).length === 0 && !settings(ctx)[FOLDER], `leaving ${where} made ${readdirSync(dir)} and set ${settings(ctx)[FOLDER]}`);
          };
          // The first from the vault's editor tab, which has the same button once its folder setting is taken away.
          const old = path.join(ctx.s.dir, 'new-vault-old');
          mkdirSync(path.join(old, 'items'), { recursive: true });
          writeFileSync(path.join(old, 'PROTOCOL.md'), '# Synthetic protocol for the end-to-end tests\n');
          await withSetting(ctx, FOLDER, old, () => runCommand(ctx, 'Open Agent Vault in an Editor Tab'));
          const tab = await frameWith(ctx.page, 'main[aria-label="Agent vault list"] [data-action="createVault"]', "the vault's tab with no folder set", 30_000);
          await tab.click('[data-action="createVault"]');
          await (await folderDialog(ctx)).press('Escape');
          await nothing('the folder dialog');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, dir);
          await (await box(ctx, 'first project')).press('Escape');
          await nothing('the project box');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, dir);
          await answer(ctx, 'first project', 'Demo');
          await answer(ctx, 'project key');
          await click(await modal(ctx, 'Create an agent vault in'), 'Cancel');
          await nothing('the confirmation');
        });
      },
    },
    {
      name: 'vault-create-refused',
      prompt: 'E2E vault create refused',
      async run(ctx) {
        await withFolder(ctx, async (dir) => {
          const repo = path.join(dir, 'repo');
          const inside = path.join(repo, 'inside');
          mkdirSync(inside, { recursive: true });
          git(repo, 'init', '-q');
          const vault = path.join(dir, 'vault');
          mkdirSync(path.join(vault, 'items'), { recursive: true });
          writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Synthetic protocol for the end-to-end tests\n');
          await runCommand(ctx, COMMAND);
          await pickFolder(ctx, inside);
          const refused = await modal(ctx, 'because it is in a Git repository');
          assert((await refused.innerText()).includes('Nothing was changed.'), 'the refusal does not say nothing was changed');
          await click(refused, 'Pick Another Folder');
          await pickFolder(ctx, vault);
          await click(await modal(ctx, 'is already an agent vault'), 'Use This Vault');
          await folderSet(ctx, vault);
          assert(readdirSync(inside).length === 0, `the refused folder has ${readdirSync(inside)}`);
          // Core adds folders of its own to a vault the view opens, so only what creating one would have changed is checked.
          assert(!existsSync(path.join(vault, '.git')) && readFileSync(path.join(vault, 'PROTOCOL.md'), 'utf8').startsWith('# Synthetic'), `the vault that was there was changed: ${readdirSync(vault)}`);
          assert(!/could not be created/.test(await toastText(ctx)), await toastText(ctx));
        });
      },
    },
  ],
};
