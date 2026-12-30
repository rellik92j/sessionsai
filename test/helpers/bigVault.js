// A synthetic agent vault with many items, written straight to its files: core makes a git commit per item it creates,
// which takes minutes for a thousand. Core reads the files back as its own. Used by the tests of a vault past core's
// 500-item limit (SA-481), by scripts/measure-vault-view.mjs and by the e2e scenarios that need a list that scrolls.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VaultService } = require(path.join(__dirname, '..', '..', 'vendor', 'vault', 'host.cjs'));

const AT = '2026-01-02T03:04:05.000Z';

/** One item's file, in core's own format. `item` has at least `n`, `summary` and `status`; `parent` is another's `n`. */
function itemFile({ n, summary, status, type = 'task', parent, rank, priority = 'medium', branch, comments = 0, text = '' }) {
  return [
    '---',
    `id: 00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    `key: SA-${n}`,
    'project: SA',
    `type: ${type}`,
    `summary: ${summary}`,
    `status: ${status}`,
    `priority: ${priority}`,
    'cadence: none',
    ...(parent ? [`parent: SA-${parent}`] : []),
    ...(rank ? [`rank: ${rank}`] : []),
    ...(branch ? ['links:', '  - type: url', `    target: https://example.com/tree/${branch}`, '    label: branch', `    addedAt: ${AT}`] : []),
    ...(comments ? ['comments:', ...Array.from({ length: comments }, (_, i) => [`  - author: agent@work-${n}`, `    at: ${AT}`, `    body: Synthetic comment ${i}. ${text}`]).flat()] : []),
    'sync:',
    '  state: never',
    `created: ${AT}`,
    `updated: ${AT}`,
    '---',
    '',
    text,
    '',
  ].join('\n');
}

/** Makes the vault in a new folder in `under` and returns its path: project SA, with `items[i]` as SA-(i+1). */
async function makeBigVault(items, under = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(under, 'sessionsai-big-vault-'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(root);
    await svc.createProject({ key: 'SA', name: 'Synthetic' });
  } finally {
    await svc.close();
  }
  items.forEach((item, i) => fs.writeFileSync(path.join(root, 'items', `SA-${i + 1}.md`), itemFile({ ...item, n: i + 1 })));
  fs.writeFileSync(path.join(root, '.counters.json'), `${JSON.stringify({ SA: items.length })}\n`);
  fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
  return root;
}

module.exports = { makeBigVault };
