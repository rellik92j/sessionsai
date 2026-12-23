// How long the Agent Vault view and the vault's editor tab take to read a big vault, and how big the vault's snapshot is
// beside what each posts to its page (SA-481, SA-487, SA-496):
//
//   npm run compile && node scripts/measure-vault-view.mjs [items] [runs]
//
// Makes a synthetic vault in a temp folder (1,000 items by default, one in ten open, each with a 1.5 KB text and three
// comments), opens it with the bundled core, and prints medians. "snapshot" is AgentVaultHost.snapshot(), core's read
// of every file from disk; the rest is SessionsAI's own work on it. "tab, new order" is what a click on a heading costs.
import { rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require(path.join(EXT, 'out', 'vaultHost.js'));
const { buildVaultView } = require(path.join(EXT, 'out', 'vaultItems.js'));
const { arrange, buildBoard, buildTabBase, buildTabModel } = require(path.join(EXT, 'out', 'vaultTabModel.js'));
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
  const tabView = { group: 'parent', sort: { column: 'updated', dir: 'desc' } };
  let snapshot;
  let base;
  for (let i = 0; i < runs; i++) {
    snapshot = await timed('snapshot', () => host.snapshot());
    const ready = await timed('ready set', () => host.ready());
    await timed('view model', () => view(snapshot, ready));
    base = await timed('tab, rows', () => buildTabBase(root, snapshot, ready, (k) => host.dependencies(k), host.rules()));
    await timed('tab, new order', () => arrange(base, tabView));
    await timed('tab, cards', () => buildBoard(base));
    await timed('link index', () => buildLinkIndex(snapshot.items));
  }
  console.log(`${count} items, ${snapshot.items.length} in the snapshot; ${runs} runs, medians in ms`);
  for (const [name, all] of Object.entries(times)) {
    const sorted = [...all].sort((a, b) => a - b);
    console.log(`${name.padEnd(24)} ${sorted[Math.floor(sorted.length / 2)].toFixed(1).padStart(8)}   (${sorted[0].toFixed(1)} to ${sorted.at(-1).toFixed(1)})`);
  }
  const kb = (value) => `${Math.round(JSON.stringify(value).length / 1024)} KB`;
  console.log(`the snapshot, never posted: ${kb(snapshot)}`);
  console.log(`message to the view's page: ${kb(view(snapshot, host.ready()))}`);
  console.log(`message to the tab's page: ${kb(buildTabModel(base, tabView))}`);
} finally {
  await host.dispose();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
