// View diff on a Copilot CLI write's card (SA-390): one read-only diff for each file it changes, all of them the card's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

/** permissionDiff.js on a fake VS Code whose `vscode.diff` opens a tab, and runs `onDiff` once it has. */
function load(onDiff = () => undefined) {
  const tabs = [];
  const titles = [];
  let provider;
  const uri = (o) => ({ ...o, toString: () => `${o.scheme}:${o.path}?${o.query ?? ''}`, with: (c) => uri({ ...o, ...c }) });
  const vscode = {
    ViewColumn: { Beside: -2 },
    Uri: { from: uri, file: (f) => uri({ scheme: 'file', path: f, fsPath: f }) },
    workspace: { textDocuments: [], registerTextDocumentContentProvider: (_scheme, p) => ((provider = p), { dispose() {} }) },
    window: { tabGroups: { get all() { return [{ tabs }]; }, close: async (gone) => gone.forEach((t) => tabs.splice(tabs.indexOf(t), 1)), onDidChangeTabs: () => ({ dispose() {} }) } },
    commands: {
      executeCommand: async (_command, original, modified, title) => {
        tabs.push({ input: { original, modified } });
        titles.push(title);
        await onDiff();
      },
    },
  };
  const realLoad = Module._load;
  Module._load = (request, ...rest) => (request === 'vscode' ? vscode : realLoad(request, ...rest));
  try {
    for (const name of ['permissionDiff', 'textDiff']) delete require.cache[require.resolve(`../out/${name}`)];
    const { PermissionDiffs } = require('../out/permissionDiff');
    return { PermissionDiffs, tabs, titles, text: (u) => provider.provideTextDocumentContent(u) };
  } finally {
    Module._load = realLoad;
  }
}

const card = () => ({
  kind: 'permission',
  requestId: 'r1',
  state: 'pending',
  toolName: 'apply_patch',
  input: {},
  copilot: { kind: 'write', files: [{ file: 'a.txt', before: 'one\n', after: 'two\n' }, { file: 'new.txt', after: 'fresh\n' }] },
});

test('each file opens in its own diff, a changed one named on the card, and answering closes them all', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-copilot-diff-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed since\n');
    const { PermissionDiffs, tabs, titles, text } = load();
    const diffs = new PermissionDiffs(path.join(dir, 'copies'));
    const owner = {};
    assert.equal(await diffs.openCopilot(owner, card(), (f) => path.join(dir, f)), true);
    assert.deepEqual(titles, ["a.txt (now) ↔ Copilot's proposal", "new.txt (new file) ↔ Copilot's proposal"]);
    assert.deepEqual(tabs.map((t) => [text(t.input.original), text(t.input.modified)]), [['changed since\n', 'two\n'], ['', 'fresh\n']]);
    assert.deepEqual(diffs.state(owner, 'r1'), { editing: false, problem: 'a.txt: the file has changed since Copilot planned this' });
    await diffs.settle(owner, new Set(['r1']));
    assert.equal(tabs.length, 2, 'they stay while the card waits');
    await diffs.settle(owner, new Set());
    assert.equal(tabs.length, 0);
    assert.equal(diffs.state(owner, 'r1'), undefined);
    assert.equal(await diffs.openCopilot(owner, { ...card(), copilot: { kind: 'write' } }, (f) => f), false, 'no whole text, no diff');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a card answered while its first diff opens gets no second one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-copilot-diff-'));
  try {
    const c = card();
    const { PermissionDiffs, titles } = load(() => void (c.state = 'allowed'));
    await new PermissionDiffs(path.join(dir, 'copies')).openCopilot({}, c, (f) => path.join(dir, f));
    assert.equal(titles.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
