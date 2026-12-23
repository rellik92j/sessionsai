// Git history for a synthetic agent vault, for the tests of an item's history (SA-520) and scripts/measure-vault-history.mjs.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { VaultService } = require(path.join(__dirname, '..', '..', 'vendor', 'vault', 'host.cjs'));

/** Starts git history in the vault at `root`, as todo-vault itself does, with what is there now as the first commit. */
async function turnOnHistory(root) {
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.open(root);
    await svc.stopWatching();
    const { outcome } = await svc.turnOnHistory({ identity: { name: 'Synthetic Person', email: 'synthetic@example.com' } });
    if (outcome !== 'done') {
      throw new Error(`history was not turned on: ${outcome}`);
    }
  } finally {
    await svc.close();
  }
}

/**
 * Commits `count` more changes, one item each, a minute apart: change `i` sets the summary of SA-`pick(i)` to
 * "Change i". Through one `git fast-import`, since a real commit per change takes minutes for a thousand.
 */
function addCommits(root, count, pick) {
  const git = (args, input) => execFileSync('git', args, { cwd: root, input, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
  const branch = git(['symbolic-ref', 'HEAD']).trim();
  const start = Math.floor(Date.now() / 1000) - count * 60;
  const files = new Map();
  const out = [];
  for (let i = 1; i <= count; i++) {
    const file = `items/SA-${pick(i)}.md`;
    const text = (files.get(file) ?? fs.readFileSync(path.join(root, file), 'utf8')).replace(/^summary: .*$/m, `summary: Change ${i}`);
    files.set(file, text);
    const message = `Update SA-${pick(i)}`;
    out.push(`commit ${branch}`, `committer Synthetic Person <synthetic@example.com> ${start + i * 60} +0000`, `data ${Buffer.byteLength(message)}`, message);
    if (i === 1) {
      out.push(`from ${branch}^0`);
    }
    out.push(`M 100644 inline ${file}`, `data ${Buffer.byteLength(text)}`, text);
  }
  git(['fast-import', '--quiet'], `${out.join('\n')}\n`);
  git(['reset', '--hard', '--quiet']);
}

module.exports = { addCommits, turnOnHistory };
