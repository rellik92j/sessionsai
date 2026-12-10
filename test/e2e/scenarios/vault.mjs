// The vault area: the Agent Vault view (SA-434) in SessionsAI's activity bar container. The ready set, the status
// groups, the filters, a live update from a file written during the test, the no-vault states, and a row opened
// read-only. See docs/dev/e2e.md for how to add a scenario.
//
// `seed` builds a throwaway vault in the sandbox (`vault-view`) before VS Code starts, with the bundled core
// (vendor/vault/host.cjs) in the runner's Node, so the files are core's own format and nothing is hand-written. Its
// items are synthetic. The folder setting is never set for the whole run: each scenario sets it with `withSetting`
// and it is removed afterwards, so the chat and resume areas' vault scenarios are unaffected. Scenarios find rows by
// key, never by total counts.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { assert, frameWith, openCommandPalette, ROOT, waitFor } from '../harness.mjs';
import { withSetting } from './resume.mjs';

const require = createRequire(import.meta.url);
const HOST = path.join(ROOT, 'vendor', 'vault', 'host.cjs');

/** The seeded vault's folder; not `agent-vault`, which the resume area's `withAgentVault` deletes. */
const vaultDir = (s) => path.join(s.dir, 'vault-view');
const PAGE = 'main[aria-label="Agent vault items"]';
const FOLDER = 'agentVault.folder';

/**
 * DEMO, with an item in every status: 1 done; 2 todo after 1 (ready); 3 todo waiting on 4; 4 in progress, high,
 * assigned; 5 todo, highest, a bug (ready); 6 disregard; 7 blocked; 8 in review; 9 an umbrella; 10 todo but assigned;
 * 11 waiting on 12, which is deleted (a key that names nothing). OTHER: 1, a story (ready). ARC: archived, 1 done.
 */
async function seed(s) {
  const { VaultService } = require(HOST);
  const dir = vaultDir(s);
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(dir);
    await svc.createProject({ key: 'DEMO', name: 'Demo work' });
    await svc.createProject({ key: 'OTHER', name: 'Other work' });
    await svc.createProject({ key: 'ARC', name: 'Archived work' });
    const make = (summary, more = {}) => svc.createItem({ project: 'DEMO', summary, ...more });
    await make('E2E vault finished thing', { status: 'done' });
    await make('E2E vault follows the finished thing', { dependsOn: ['DEMO-1'], labels: ['parsers'] });
    await make('E2E vault waits on open work');
    await make('E2E vault open work', { status: 'in_progress', priority: 'high', assignee: 'ext-worker@e2e-branch' });
    await svc.updateItem('DEMO-3', { dependsOn: ['DEMO-4'] });
    await make('E2E vault urgent ready bug', { priority: 'highest', type: 'bug' });
    await make('E2E vault dropped thing', { status: 'disregard' });
    await make('E2E vault stuck thing', { status: 'blocked' });
    await make('E2E vault thing to review', { status: 'in_review', assignee: 'reviewer' });
    await make('E2E vault gathers others', { labels: ['umbrella'] });
    await make('E2E vault taken todo', { assignee: 'ext-worker@other-branch' });
    await make('E2E vault waits on a gone thing');
    await make('E2E vault gone thing');
    await svc.updateItem('DEMO-11', { dependsOn: ['DEMO-12'] });
    await svc.deleteItem('DEMO-12', false);
    await svc.createItem({ project: 'OTHER', summary: 'E2E vault other project thing', type: 'story' });
    await svc.createItem({ project: 'ARC', summary: 'E2E vault archived thing', status: 'done' });
    await svc.hideProject('ARC');
  } finally {
    await svc.stopWatching();
  }
  writeFileSync(path.join(dir, 'PROTOCOL.md'), '# Synthetic protocol for the end-to-end tests\n');
}

/** Runs `fn(svc)` with a second VaultService on the seeded vault, as an agent writing it from outside VS Code. */
async function withOutsideWriter(s, fn) {
  const { VaultService } = require(HOST);
  const svc = new VaultService({ log: () => undefined });
  await svc.open(vaultDir(s));
  try {
    return await fn(svc);
  } finally {
    await svc.stopWatching();
  }
}

/** Core's own ready set for the seeded vault, in its work order. */
const coreReady = (s) => withOutsideWriter(s, async (svc) => svc.listItems({ ready: true, sort: 'work', limit: 500 }).items.map((i) => i.key));

/** Shows the Agent Vault view (SessionsAI: Focus on Agent Vault View) and returns its webview frame. */
async function vaultView(ctx) {
  for (const f of ctx.page.frames()) {
    if (!f.isDetached() && (await f.$(PAGE).catch(() => null)) && (await f.evaluate(() => document.visibilityState === 'visible').catch(() => false))) return f;
  }
  await openCommandPalette(ctx.page);
  await ctx.page.keyboard.type('Focus on Agent Vault View');
  const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Focus on Agent Vault View' }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
  return frameWith(ctx.page, PAGE, 'the Agent Vault view');
}

/** Runs `fn(frame)` with the view on the seeded vault, once it shows its rows. */
function withVault(ctx, fn) {
  return withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
    const frame = await vaultView(ctx);
    await waitFor('the view to show the vault\'s rows', () => frame.$('.row[data-key="DEMO-4"]').catch(() => null), 20_000);
    return fn(frame);
  });
}

/** The keys of the rows in a group ('ready' or a status), in the order shown. */
const groupKeys = (frame, group) => frame.$$eval(`.group[data-group="${group}"] .row[data-key]`, (els) => els.map((e) => e.dataset.key));
/** Every row key shown, in order. */
const shownKeys = (frame) => frame.$$eval('.row[data-key]', (els) => els.map((e) => e.dataset.key));

/** The view's description in its pane header ("3 ready"). */
const description = (ctx) =>
  ctx.page.locator('.pane-header', { hasText: 'Agent Vault' }).locator('.description').first().textContent().catch(() => '');

async function typeFilter(frame, text) {
  await frame.fill('#q', text);
  await frame.dispatchEvent('#q', 'input');
}

const scenarios = [
  {
    name: 'vault-ready-set',
    prompt: 'E2E vault ready set',
    async run(ctx) {
      const expected = (await coreReady(ctx.s)).filter((k) => !k.startsWith('ARC-'));
      assert(expected.includes('DEMO-5') && expected.includes('DEMO-2') && expected.includes('OTHER-1'), `core's ready set is not the seeded one: ${expected}`);
      await withVault(ctx, async (frame) => {
        await waitFor('the Ready section to list core\'s ready set, in its order', async () => JSON.stringify(await groupKeys(frame, 'ready')) === JSON.stringify(expected), 10_000).catch(async () => {
          throw new Error(`Ready shows ${JSON.stringify(await groupKeys(frame, 'ready'))}, core says ${JSON.stringify(expected)}`);
        });
        // Not ready: waiting on open work, on a gone key, an umbrella, an assigned todo.
        for (const k of ['DEMO-3', 'DEMO-11', 'DEMO-9', 'DEMO-10']) assert(!expected.includes(k), `${k} is in the ready set`);
        const header = await frame.$eval('.group[data-group="ready"] .group-header .n', (el) => el.textContent.trim());
        assert(header === String(expected.length), `the Ready count says ${header}`);
        await waitFor(`the view's description to say "${expected.length} ready"`, async () => (await description(ctx)) === `${expected.length} ready`, 5_000).catch(async () => {
          throw new Error(`the description says "${await description(ctx)}"`);
        });
      });
    },
  },
  {
    name: 'vault-status-groups',
    prompt: 'E2E vault status groups',
    async run(ctx) {
      await withVault(ctx, async (frame) => {
        const headers = await frame.$$eval('.group-header', (els) =>
          els.map((e) => [e.closest('.group').dataset.group, e.querySelector('.label').textContent, e.querySelector('.n').textContent, e.getAttribute('aria-expanded')]),
        );
        const order = headers.map((h) => h[0]);
        assert(JSON.stringify(order) === JSON.stringify(['ready', 'in_progress', 'in_review', 'blocked', 'todo', 'done', 'disregard']), `the groups are ${JSON.stringify(order)}`);
        const byGroup = Object.fromEntries(headers.map((h) => [h[0], h]));
        assert(byGroup.done[3] === 'false' && byGroup.disregard[3] === 'false', 'Done and Disregard are not collapsed');
        assert(byGroup.todo[3] === 'true', 'To Do is collapsed');
        assert(byGroup.done[2] === '1' && byGroup.disregard[2] === '1', `the closed counts are ${byGroup.done[2]} and ${byGroup.disregard[2]}`);
        assert((await groupKeys(frame, 'done')).length === 0, 'a collapsed group draws its rows');
        assert(JSON.stringify(await groupKeys(frame, 'in_progress')) === '["DEMO-4"]', 'In Progress is not DEMO-4');
        assert(JSON.stringify(await groupKeys(frame, 'in_review')) === '["DEMO-8"]', 'In Review is not DEMO-8');
        assert(JSON.stringify(await groupKeys(frame, 'blocked')) === '["DEMO-7"]', 'Blocked is not DEMO-7');
        const todo = await groupKeys(frame, 'todo');
        for (const k of ['DEMO-2', 'DEMO-3', 'DEMO-5', 'DEMO-9', 'DEMO-10', 'DEMO-11', 'OTHER-1']) assert(todo.includes(k), `To Do has no ${k}`);
        assert(todo.indexOf('OTHER-1') > todo.indexOf('DEMO-11'), 'projects are not in order within To Do');
        assert(!(await shownKeys(frame)).some((k) => k.startsWith('ARC-')), 'an archived project shows');
        assert(!(await frame.$('[data-project="ARC"]')), 'an archived project has a chip');

        // Opening Done shows its row; closing it again puts it back.
        await frame.click('.group[data-group="done"] .group-header');
        await waitFor('Done to open', async () => JSON.stringify(await groupKeys(frame, 'done')) === '["DEMO-1"]', 5_000);
        await frame.click('.group[data-group="done"] .group-header');
        await waitFor('Done to close', async () => (await groupKeys(frame, 'done')).length === 0, 5_000);

        // A row: type and priority icons, the assignee's role with the full name in its tooltip.
        const open = await frame.$eval('.row[data-key="DEMO-4"]', (el) => ({
          type: el.querySelector('.type').className,
          prio: el.querySelector('.prio').className + ' ' + (el.querySelector('.prio .codicon')?.className ?? ''),
          assignee: el.querySelector('.assignee').textContent.trim(),
          assigneeTip: el.querySelector('.assignee').dataset.tip,
          text: el.querySelector('.text').textContent,
        }));
        assert(/codicon-tasklist/.test(open.type) && /t-task/.test(open.type), `DEMO-4's type icon is ${open.type}`);
        assert(/p-high/.test(open.prio) && /codicon-chevron-up/.test(open.prio), `DEMO-4's priority icon is ${open.prio}`);
        assert(open.assignee === 'ext-worker', `DEMO-4's assignee chip says ${open.assignee}`);
        assert(open.assigneeTip === 'Assignee: ext-worker@e2e-branch', `DEMO-4's assignee tooltip is ${open.assigneeTip}`);
        assert(open.text === 'E2E vault open work', `DEMO-4's summary is ${open.text}`);
        const bug = await frame.$eval('.group[data-group="ready"] .row[data-key="DEMO-5"]', (el) => el.querySelector('.type').className + ' ' + el.querySelector('.prio .codicon').className);
        assert(/codicon-bug/.test(bug) && /codicon-arrow-up/.test(bug), `DEMO-5's icons are ${bug}`);
        assert(!(await frame.$('.row[data-key="DEMO-2"] .prio .codicon')), 'a medium priority shows an icon');

        // Waiting on: the count, and each key with its status in the tooltip.
        const waiting = (key) => frame.$eval(`.row[data-key="${key}"] .waiting`, (el) => ({ text: el.textContent.trim(), tip: el.dataset.tip }));
        const w3 = await waiting('DEMO-3');
        assert(w3.text === 'waiting on 1' && w3.tip === 'Waiting on:\nDEMO-4: in progress', `DEMO-3 waits: ${JSON.stringify(w3)}`);
        const w11 = await waiting('DEMO-11');
        assert(w11.tip === 'Waiting on:\nDEMO-12: no such item', `DEMO-11 waits: ${JSON.stringify(w11)}`);
        assert(!(await frame.$('.row[data-key="DEMO-2"] .waiting')), 'a met dependency shows a waiting chip');
      });
    },
  },
  {
    name: 'vault-filters',
    prompt: 'E2E vault filters',
    async run(ctx) {
      await withVault(ctx, async (frame) => {
        try {
          // By assignee: the two ext-worker items, once each (neither is ready).
          await typeFilter(frame, 'EXT-WORKER');
          await waitFor('the filter to leave the ext-worker items', async () => JSON.stringify(await shownKeys(frame)) === '["DEMO-4","DEMO-10"]', 5_000).catch(async () => {
            throw new Error(`the filter left ${JSON.stringify(await shownKeys(frame))}`);
          });
          assert(!(await frame.$('.group[data-group="blocked"]')), 'an empty group shows while filtering');
          // By key, and words across fields: all must match.
          await typeFilter(frame, 'demo-7');
          await waitFor('the filter to leave DEMO-7', async () => JSON.stringify(await shownKeys(frame)) === '["DEMO-7"]', 5_000);
          await typeFilter(frame, 'parsers follows');
          await waitFor('a label and a summary word to leave DEMO-2', async () => (await shownKeys(frame)).every((k) => k === 'DEMO-2'), 5_000);
          await typeFilter(frame, 'parsers nothing-like-this');
          await waitFor('Nothing matches', async () => /Nothing matches/.test(await frame.$eval(PAGE, (el) => el.textContent)), 5_000);
          // Esc clears it.
          await frame.focus('#q');
          await frame.press('#q', 'Escape');
          await waitFor('Esc to clear the filter', async () => (await frame.inputValue('#q')) === '' && (await shownKeys(frame)).includes('DEMO-4'), 5_000);

          // The OTHER chip shows OTHER alone; All puts every project back.
          await frame.click('[data-project="OTHER"]');
          await waitFor('only OTHER to show', async () => {
            const keys = await shownKeys(frame);
            return keys.length > 0 && keys.every((k) => k.startsWith('OTHER-'));
          }, 5_000);
          assert((await frame.getAttribute('[data-project="OTHER"]', 'aria-pressed')) === 'true', 'the OTHER chip is not pressed');
          await frame.click('[data-project="*"]');
          await waitFor('every project to show again', async () => (await shownKeys(frame)).includes('DEMO-4'), 5_000);

          // The filter outlives the view being hidden and shown (getState).
          await typeFilter(frame, 'stuck');
          await waitFor('the filter to leave DEMO-7', async () => JSON.stringify(await shownKeys(frame)) === '["DEMO-7"]', 5_000);
          const icon = ctx.page.locator('.activitybar .action-item', { has: ctx.page.locator('[aria-label^="SessionsAI"]') }).first();
          await icon.click();
          await waitFor('the view to be hidden', async () => frame.isDetached() || !(await frame.$(PAGE).catch(() => null)) || (await frame.evaluate(() => document.visibilityState !== 'visible').catch(() => true)), 10_000);
          await vaultView(ctx);
          const again = await frameWith(ctx.page, `${PAGE} .row[data-key="DEMO-7"]`, 'the view shown again, with its rows').catch(async (err) => {
            const pages = [];
            for (const f of ctx.page.frames()) {
              if (!f.isDetached() && (await f.$(PAGE).catch(() => null))) pages.push((await f.$eval('#app', (el) => el.textContent).catch(() => '?')).replace(/\s+/g, ' ').slice(0, 200));
            }
            throw new Error(`${err.message}; the view's pages say: ${JSON.stringify(pages)}`);
          });
          assert((await again.inputValue('#q')) === 'stuck', `the filter came back as "${await again.inputValue('#q')}"`);
          await waitFor('the filter to apply again', async () => JSON.stringify(await shownKeys(again)) === '["DEMO-7"]', 5_000);
        } finally {
          // Put the filter back for the next scenario.
          const f = await vaultView(ctx);
          await typeFilter(f, '');
          if ((await f.$('[data-project="*"]')) && (await f.getAttribute('[data-project="*"]', 'aria-pressed')) !== 'true') await f.click('[data-project="*"]');
        }
      });
    },
  },
  {
    name: 'vault-live-update',
    prompt: 'E2E vault live update',
    async run(ctx) {
      await withVault(ctx, async (frame) => {
        let created;
        try {
          await withOutsideWriter(ctx.s, async (svc) => {
            created = (await svc.createItem({ project: 'DEMO', summary: 'E2E vault written during the test', priority: 'highest' })).key;
            await svc.transition('DEMO-4', 'in_review');
          });
          await waitFor(`${created} in Ready and DEMO-4 in In Review, with no reload`, async () => (await groupKeys(frame, 'ready')).includes(created) && (await groupKeys(frame, 'in_review')).includes('DEMO-4'), 15_000).catch(async () => {
            throw new Error(`Ready: ${JSON.stringify(await groupKeys(frame, 'ready'))}, In Review: ${JSON.stringify(await groupKeys(frame, 'in_review'))}`);
          });
          assert(!(await groupKeys(frame, 'in_progress')).includes('DEMO-4'), 'DEMO-4 is still in In Progress');
        } finally {
          await withOutsideWriter(ctx.s, async (svc) => {
            if (created) await svc.deleteItem(created, false);
            const now = svc.listItems({ project: 'DEMO', limit: 500 }).items.find((i) => i.key === 'DEMO-4');
            if (now?.status === 'in_review') await svc.transition('DEMO-4', 'in_progress');
          });
        }
        await waitFor('the view to show the vault as it was', async () => (await groupKeys(frame, 'in_progress')).includes('DEMO-4') && !(await groupKeys(frame, 'ready')).includes(created), 15_000);
      });
    },
  },
  {
    name: 'vault-no-folder',
    prompt: 'E2E vault no folder',
    async run(ctx) {
      await withSetting(ctx, FOLDER, undefined, async () => {
        const frame = await vaultView(ctx);
        await waitFor('the no-folder state', async () => /No agent vault folder is set/.test(await frame.$eval(PAGE, (el) => el.textContent)), 15_000);
        assert(!(await frame.isVisible('#q')), 'the filter shows with no vault');
        await frame.click('[data-action="openSetting"]');
        const settings = ctx.page.locator('.settings-editor');
        await settings.waitFor({ state: 'visible', timeout: 10_000 });
        await waitFor('the Settings editor to show the folder setting', async () => /Agent Vault.*Folder/s.test((await settings.innerText().catch(() => '')) || ''), 10_000).catch(async () => {
          throw new Error(`the Settings editor shows: ${((await settings.innerText().catch(() => '')) || '').slice(0, 300)}`);
        });
      });
    },
  },
  {
    name: 'vault-not-a-vault',
    prompt: 'E2E vault not a vault',
    async run(ctx) {
      const dir = path.join(ctx.s.dir, 'vault-view-not-a-vault');
      mkdirSync(dir, { recursive: true });
      try {
        await withSetting(ctx, FOLDER, dir, async () => {
          const frame = await vaultView(ctx);
          await waitFor('the not-a-vault state, with the reason', async () => {
            const text = await frame.$eval(PAGE, (el) => el.textContent);
            return /The agent vault is not open/.test(text) && text.includes('is not a vault: it has no items folder');
          }, 15_000).catch(async () => {
            throw new Error(`the view says: ${(await frame.$eval(PAGE, (el) => el.textContent)).replace(/\s+/g, ' ').trim()}`);
          });
          assert(await frame.isVisible('[data-action="openSetting"]'), 'no Open Setting button');
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'vault-open-item',
    prompt: 'E2E vault open item',
    async run(ctx) {
      const file = path.join(vaultDir(ctx.s), 'items', 'DEMO-4.md');
      const before = readFileSync(file, 'utf8');
      await withVault(ctx, async (frame) => {
        await frame.click('.row[data-key="DEMO-4"]');
        const tab = ctx.page.locator('.part.editor .tabs-container .tab', { hasText: 'DEMO-4.md' }).first();
        await tab.waitFor({ state: 'visible', timeout: 10_000 });
        // The preview tab: VS Code draws its title in italics.
        await waitFor('the item to open in the preview tab', async () => (await tab.locator('.italic').count()) > 0, 5_000).catch(async () => {
          throw new Error(`the tab is not a preview: ${await tab.innerHTML()}`);
        });
        // Read-only for the session: the mark is set just after the tab opens (the command acts on the active editor),
        // so wait for the tab's lock badge before typing; then typing says so, and changes nothing.
        await waitFor('the tab to show the read-only lock badge', async () => (await tab.locator('[class*="monaco-decoration-iconBadge"]').count()) > 0, 10_000).catch(async () => {
          throw new Error(`the tab shows no read-only badge: ${await tab.innerHTML()}`);
        });
        const editor = ctx.page.locator('.part.editor .editor-instance .monaco-editor').first();
        await editor.click();
        await ctx.page.keyboard.type('x');
        const message = ctx.page.locator('.part.editor .monaco-editor-overlaymessage', { hasText: /read-only/i }).first();
        await message.waitFor({ state: 'visible', timeout: 5_000 }).catch(async () => {
          throw new Error(`typing in the item showed no read-only message; the tab: ${await tab.innerHTML()}`);
        });
        assert(!/\bdirty\b/.test((await tab.getAttribute('class')) ?? ''), 'the tab is dirty after typing');
        assert(readFileSync(file, 'utf8') === before, 'the item file changed');
        // A second row replaces the preview tab rather than adding one.
        await frame.click('.row[data-key="DEMO-7"]');
        await ctx.page.locator('.part.editor .tabs-container .tab', { hasText: 'DEMO-7.md' }).first().waitFor({ state: 'visible', timeout: 10_000 });
        await waitFor('DEMO-4 to give its preview tab to DEMO-7', async () => (await ctx.page.locator('.part.editor .tabs-container .tab', { hasText: 'DEMO-4.md' }).count()) === 0, 5_000);
      });
    },
  },
];

export default {
  name: 'vault',
  seed,
  scenarios,
};
