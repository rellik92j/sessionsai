// How long one edit of an agent vault item takes, and how often it reads the whole vault (SA-514):
//
//   npm run compile && node scripts/measure-vault-edit.mjs [items] [rounds]
//
// Makes a synthetic vault in a temp folder (620 items by default, each with a 4,000-character text, history on), and
// only ever edits that one: it takes no folder. Each round does what an edit of a priority does, through the extension's
// own AgentVaultHost: what the slowest picker opens from, the fresh read after the choice, the write, and then the watcher's
// update. Prints medians. The times depend on what else the machine is doing, so it prints how busy the processors were;
// the counts of whole-vault reads do not. Run it before and after a new todo-vault release is pinned, and compare.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const [count, rounds] = [process.argv[2] ?? '620', process.argv[3] ?? '9'].map(Number);
if (process.argv.length > 4 || !Number.isInteger(count) || count < 2 || !Number.isInteger(rounds) || rounds < 1) {
  console.error('usage: node scripts/measure-vault-edit.mjs [items, 2 or more] [rounds, 1 or more]');
  process.exit(2);
}

const require = createRequire(import.meta.url);
const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require(path.join(EXT, 'out', 'vaultHost.js'));
const { knownValues } = require(path.join(EXT, 'out', 'vaultItemEdits.js'));
const { VaultService } = require(path.join(EXT, BUNDLED_HOST_PATH));
const { makeBigVault } = require(path.join(EXT, 'test', 'helpers', 'bigVault.js'));

const text = 'Synthetic text for a synthetic item. '.repeat(109).slice(0, 4000);
const root = await makeBigVault(Array.from({ length: count }, (_, i) => ({ summary: `Synthetic item ${i}`, status: i % 10 ? 'done' : 'todo', text })));

const isKind = (kind) => (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.[kind]();
const host = new AgentVaultHost({
  load: () => ({ host: require(path.join(EXT, BUNDLED_HOST_PATH)), rules: require(path.join(EXT, BUNDLED_RULES_PATH)) }),
  folder: () => root,
  probe: { isDirectory: isKind('isDirectory'), isFile: isKind('isFile') },
  personalOk: () => false,
  log: (line) => console.error(line),
  env: {},
});

// The first item is never edited, so its file is read once per read of the whole vault.
const unedited = path.join(root, 'items', 'SA-1.md');
const readFile = fs.promises.readFile;
let files = 0;
let loads = 0;
fs.promises.readFile = (file, ...rest) => {
  files++;
  loads += path.normalize(String(file)) === unedited ? 1 : 0;
  return readFile(file, ...rest);
};

const rows = {};
const add = (name, value) => (rows[name] ??= []).push(value);
/** Runs `fn`, and adds its time and its reads of the whole vault under `name`. */
async function timed(name, fn, keep) {
  const [t, before] = [performance.now(), loads];
  const result = await fn();
  if (keep) {
    add(name, performance.now() - t);
    add(`${name}: whole-vault reads`, loads - before);
  }
  return result;
}
const cpu = () =>
  os.cpus().reduce(
    (sum, { times }) => {
      const all = Object.values(times).reduce((a, b) => a + b, 0);
      return { all: sum.all + all, busy: sum.busy + all - times.idle };
    },
    { all: 0, busy: 0 },
  );

try {
  const setup = new VaultService({ log: () => undefined });
  try {
    await setup.open(root);
    await setup.turnOnHistory({ identity: { name: 'Synthetic', email: 'synthetic@example.com' } });
  } finally {
    await setup.close();
  }
  host.acquire();
  const state = await host.whenSettled();
  if (state.kind !== 'open') throw new Error(`the vault did not open: ${JSON.stringify(state)}`);

  let start;
  // Round -1 is a warm-up.
  for (let i = -1; i < rounds; i++) {
    const keep = i >= 0;
    if (i === 0) start = cpu();
    const key = `SA-${2 + (((i + 1) * 7) % (count - 1))}`;
    const { priority } = await timed('assignee picker opens', () => (knownValues(host.items()), host.item(key)), keep);
    const next = priority === 'high' ? 'low' : 'high';
    // The update that has this edit: another can come first, such as the one core may send once its watcher is ready.
    let heard;
    const changed = new Promise((resolve) => (heard = host.onChanged((s) => s.items.find((i) => i.key === key)?.priority === next && resolve())));
    const [began, filesBefore] = [performance.now(), files];
    await timed('fresh read', () => host.fresh(key), keep);
    await timed('write', () => host.updateItem(key, { priority: next }), keep);
    if (keep) {
      add('from the choice to the write done', performance.now() - began);
      add('from the choice to the write done: files read', files - filesBefore);
    }
    await timed("then, until the watcher's update", () => changed, keep);
    heard.dispose();
    await new Promise((r) => setTimeout(r, 200));
  }
  const end = cpu();
  console.log(`${count} items, ${rounds} rounds, processors ${Math.round((100 * (end.busy - start.busy)) / (end.all - start.all))}% busy; medians, times in ms`);
  for (const [name, all] of Object.entries(rows)) {
    const sorted = [...all].sort((a, b) => a - b);
    const digits = name.includes(': ') ? 0 : 1;
    const show = (n) => n.toFixed(digits);
    console.log(`${name.padEnd(56)} ${show(sorted[Math.floor(sorted.length / 2)]).padStart(8)}   (${show(sorted[0])} to ${show(sorted.at(-1))})`);
  }
} finally {
  await host.dispose();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
