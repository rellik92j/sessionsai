// How long the item panel's History section waits for its first page in a vault with many commits (SA-520):
//
//   npm run compile && node scripts/measure-vault-history.mjs [commits] [runs]
//
// Makes a synthetic vault in a temp folder (500 items, 3,000 commits by default, one in twenty SA-1's) and prints the
// median of AgentVaultHost.history(), core's `git log --follow` and the wording. An item with fewer changes than a page
// is the slow case: git then walks every commit in the vault.
import { rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require(path.join(EXT, 'out', 'vaultHost.js'));
const { makeBigVault } = require(path.join(EXT, 'test', 'helpers', 'bigVault.js'));
const { addCommits, turnOnHistory } = require(path.join(EXT, 'test', 'helpers', 'vaultHistory.js'));

const commits = Number(process.argv[2] ?? 3000);
const runs = Number(process.argv[3] ?? 9);
const text = 'Synthetic text for a synthetic item. '.repeat(40);

const root = await makeBigVault(Array.from({ length: 500 }, (_, i) => ({ summary: `Synthetic item ${i}`, status: 'todo', comments: 3, text })));
const stat = (p) => statSync(p, { throwIfNoEntry: false });
const host = new AgentVaultHost({
  load: () => ({ host: require(path.join(EXT, BUNDLED_HOST_PATH)), rules: require(path.join(EXT, BUNDLED_RULES_PATH)) }),
  folder: () => root,
  probe: { isDirectory: (p) => !!stat(p)?.isDirectory(), isFile: (p) => !!stat(p)?.isFile() },
  personalOk: () => false,
  log: () => undefined,
});
try {
  await turnOnHistory(root);
  addCommits(root, commits, (i) => (i % 20 ? 2 + (i % 498) : 1));
  host.acquire();
  await host.whenSettled();
  console.log(`${commits} commits, 500 items, median of ${runs}:`);
  for (const [what, key, limit] of [
    ['many changes, first 25', 'SA-1', 25],
    ['many changes, first 100', 'SA-1', 100],
    ['few changes', 'SA-7', 25],
    ['only its creation', 'SA-500', 25],
  ]) {
    const times = [];
    let history;
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      history = await host.history(key, limit);
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    console.log(`  ${what} (${history.rows.length} shown): ${Math.round(times[Math.floor(runs / 2)])} ms`);
  }
} finally {
  await host.dispose();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
