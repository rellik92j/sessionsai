// How long the Agent Vault view takes to read a big vault, and how much of it is SessionsAI's own work (SA-481):
//
//   npm run compile && node scripts/measure-vault-view.mjs [items] [runs]
//
// Makes a synthetic vault in a temp folder (1,000 items by default, one in ten open, each with a 1.5 KB text and three
// comments), opens it with the bundled core, and prints medians. "core snapshot" is VaultService.snapshot(), the read
// of every file from disk, which the view did before too; "host snapshot" is AgentVaultHost.snapshot(), that read and
// the listing of every item. The two are run in turn, so a busy machine slows both alike.
import { rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require(path.join(EXT, 'out', 'vaultHost.js'));
const { buildVaultView } = require(path.join(EXT, 'out', 'vaultItems.js'));
const { buildLinkIndex } = require(path.join(EXT, 'out', 'vaultSessionLinks.js'));
const { makeBigVault } = require(path.join(EXT, 'test', 'helpers', 'bigVault.js'));

const count = Number(process.argv[2] ?? 1000);
const runs = Number(process.argv[3] ?? 15);
const text = 'Synthetic text for a synthetic item. '.repeat(40);

const root = await makeBigVault(
  Array.from({ length: count }, (_, i) => ({ summary: `Synthetic item ${i}`, status: i % 10 ? 'done' : 'todo', branch: `work-${i}`, comments: 3, text })),
);
const host = new AgentVaultHost({
  load: () => ({ host: require(path.join(EXT, BUNDLED_HOST_PATH)), rules: require(path.join(EXT, BUNDLED_RULES_PATH)) }),
  folder: () => root,
  probe: {
    isDirectory: (p) => !!statSync(p, { throwIfNoEntry: false })?.isDirectory(),
    isFile: (p) => !!statSync(p, { throwIfNoEntry: false })?.isFile(),
  },
  personalOk: () => false,
  log: () => undefined,
  env: {},
});

const times = {};
async function timed(name, fn) {
  const t = performance.now();
  const result = await fn();
  (times[name] ??= []).push(performance.now() - t);
  return result;
}

try {
  host.acquire();
  const state = await timed('open', () => host.whenSettled());
  if (state.kind !== 'open') throw new Error(`the vault did not open: ${JSON.stringify(state)}`);
  const view = (snapshot, ready) => buildVaultView(snapshot, ready, (k) => host.dependencies(k), host.rules());
  let core;
  let every;
  for (let i = 0; i < runs; i++) {
    core = await timed('core snapshot', () => host.service.snapshot());
    every = await timed('host snapshot', () => host.snapshot());
    // On its own, for the figure the two snapshots' difference hides under disk noise.
    await timed('list every item', () => {
      for (let n = 0; n < count; n += 500) host.service.listItems({ sort: 'work', limit: 500, offset: n });
    });
    await timed('ready set', () => host.ready());
    const ready = host.ready();
    await timed('view model, core items', () => view(core, ready));
    await timed('view model, every item', () => view(every, ready));
    await timed('link index, core items', () => buildLinkIndex(core.items));
    await timed('link index, every item', () => buildLinkIndex(every.items));
  }
  console.log(`${count} items; core's snapshot has ${core.items.length}, the host's ${every.items.length}; ${runs} runs, medians in ms`);
  for (const [name, all] of Object.entries(times)) {
    const sorted = [...all].sort((a, b) => a - b);
    console.log(`${name.padEnd(24)} ${sorted[Math.floor(sorted.length / 2)].toFixed(1).padStart(8)}   (${sorted[0].toFixed(1)} to ${sorted.at(-1).toFixed(1)})`);
  }
  const ready = host.ready();
  for (const [name, snapshot] of [['core items', core], ['every item', every]]) {
    console.log(`message to the page, ${name}: ${Math.round(JSON.stringify(view(snapshot, ready)).length / 1024)} KB`);
  }
} finally {
  await host.dispose();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
