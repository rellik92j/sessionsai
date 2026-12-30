// SA-437: a session's agent vault items in its transcript: the header chip, and Session details' Vault items section
// with the first item's latest HANDOFF. Drawn from the links only: nothing at all without them.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');

/** out/transcriptPanel.js, loaded against a stand-in for the vscode module that it only needs at load time. */
function loadPanel() {
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  try {
    return require(path.join(__dirname, '..', 'out', 'transcriptPanel.js'));
  } finally {
    Module._load = originalLoad;
  }
}
const { renderSideSections, renderVaultChip, vaultKeys } = loadPanel();

const insights = {
  changed: [],
  read: [],
  commits: [],
  unresolvedCommits: [],
  pullRequests: [],
  todos: [],
  skills: [],
  commands: [],
  subagents: [],
  web: [],
  mcpServers: [],
  tools: [],
  prompts: [],
  failedTools: 0,
};
const brief = (key, status = 'in_progress') => ({ key, status, summary: `Synthetic ${key} <b>` });

test('no links: no chip and no section', () => {
  assert.equal(renderVaultChip(undefined), '');
  assert.doesNotMatch(renderSideSections(insights, ''), /data-section="vaultItems"/);
  assert.deepEqual(vaultKeys(undefined), []);
});

test('the chip names the item and its status, opens index 0, and says +N', () => {
  const one = renderVaultChip({ chip: { primary: brief('SYN-1'), owned: [brief('SYN-1')], touched: [] } });
  assert.match(one, /class="chip vault s-in_progress" data-cmd="openVaultItem" data-arg="0"/);
  assert.match(one, /SYN-1<span class="vault-status">In progress<\/span>/);
  assert.doesNotMatch(one, /vault-more/);
  assert.doesNotMatch(one, /<b>/, 'the summary is escaped');
  const more = renderVaultChip({ chip: { primary: brief('SYN-1'), owned: [brief('SYN-1'), brief('SYN-2')], touched: [] } });
  assert.match(more, /<span class="vault-more">\+1<\/span>/);
});

test('items only runs own give "N items", which asks for the picker; touched alone gives no chip', () => {
  const runs = renderVaultChip({ chip: { owned: [brief('SYN-1'), brief('SYN-2')], touched: [] } });
  assert.match(runs, /data-cmd="pickVaultItem"/);
  assert.match(runs, /2 items/);
  assert.equal(renderVaultChip({ chip: { owned: [], touched: [brief('SYN-9')] } }), '');
});

test('Session details lists the items, the first one\'s HANDOFF, and the touched ones behind Show more', () => {
  const v = {
    chip: { primary: brief('SYN-1'), owned: [brief('SYN-1')], touched: [brief('SYN-7', 'todo'), brief('SYN-9', 'done')] },
    handoff: { key: 'SYN-1', author: 'ext-worker@syn', at: '2026-11-21T09:10:00.000Z', body: `HANDOFF\n${Array.from({ length: 10 }, (_, i) => `Line ${i} costs $1 and $&`).join('\n')}` },
  };
  const html = renderSideSections(insights, '', undefined, undefined, v);
  assert.match(html, /data-section="vaultItems"/);
  assert.match(html, /data-cmd="openVaultItem" data-arg="0"/);
  assert.match(html, /data-cmd="openVaultItem" data-arg="1"/);
  assert.match(html, /data-cmd="openVaultItem" data-arg="2"/);
  assert.match(html, /Latest HANDOFF/);
  assert.match(html, /ext-worker@syn/);
  assert.match(html, /costs \$1 and \$&amp;/, 'a $ in the HANDOFF is kept as written');
  assert.match(html, /class="side-handoff clamped" data-handoff="SYN-1"/, 'a long HANDOFF is clamped');
  assert.match(html, /data-handoff-more/);
  // Worked on, then Touched with its rows hidden.
  assert.match(html, /Worked on<span>1<\/span>/);
  assert.match(html, /Touched<span>2<\/span>/);
  assert.equal((html.match(/<li hidden data-extra>/g) || []).length, 2);
  assert.match(html, /Show 2 more/);
  assert.deepEqual(vaultKeys(v), ['SYN-1', 'SYN-7', 'SYN-9']);
});

test('a short HANDOFF is not clamped, and a session that only touched items lists them all', () => {
  const short = renderSideSections(insights, '', undefined, undefined, {
    chip: { primary: brief('SYN-1'), owned: [brief('SYN-1')], touched: [] },
    handoff: { key: 'SYN-1', author: 'a@b', at: '', body: 'HANDOFF\nState: short' },
  });
  assert.match(short, /class="side-handoff" data-handoff="SYN-1"/);
  assert.doesNotMatch(short, /data-handoff-more/);
  assert.match(short, /<span>Vault item<\/span>/);
  const touched = renderSideSections(insights, '', undefined, undefined, { chip: { owned: [], touched: [brief('SYN-9')] } });
  assert.match(touched, /data-cmd="openVaultItem" data-arg="0"/);
  assert.doesNotMatch(touched, /hidden data-extra/);
});

// SA-686: the vault protocol's template has no blank line between the last bullet and the line after it.
test('a HANDOFF\'s own lines are outside the bullets above them in Session details too, short or clamped', () => {
  for (const bullets of [2, 12]) {
    const list = Array.from({ length: bullets }, (_, i) => `made-up bullet ${i}`);
    const body = ['HANDOFF', 'State: made up', 'Done this session:', ...list.map((b) => `- ${b}`), 'Next step: rest', 'Open questions: none', 'Branch/PR: a-branch, PR #1'].join('\n');
    const html = renderSideSections(insights, '', undefined, undefined, {
      chip: { primary: brief('SYN-1'), owned: [brief('SYN-1')], touched: [] },
      handoff: { key: 'SYN-1', author: 'a@b', at: '', body },
    });
    assert.equal(html.includes('data-handoff-more'), bullets === 12);
    assert.ok(
      html.includes(`<ul>\n${list.map((b) => `<li>${b}</li>\n`).join('')}</ul>\n<p>Next step: rest<br>\nOpen questions: none<br>\nBranch/PR: a-branch, PR #1</p>`),
      html,
    );
  }
});
