// SA-457: Copilot CLI sessions get their agent vault writes too, read from the record shapes Copilot CLI 1.0.123 logs
// (server and tool apart in mcpServerName / mcpToolName, beside the joined `<server>-<tool>` name; a run's calls in the
// same log under its `agentId`), so SA-437's matching links them to items as it does Claude Code sessions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseCopilotSession } = require('../out/copilotCliParser');
const { copilotVaultToolName, VaultCalls } = require('../out/vaultWork');
const { buildLinkIndex, sessionItems, sessionChip } = require('../out/vaultSessionLinks');

const fixtures = path.join(__dirname, 'fixtures');
const ID = '7c7c7c7c-2222-4333-8444-955566667777';
const RUN = '5a5a5a5a-1111-4222-8333-944455556666';
const dir = path.join(fixtures, 'copilot-cli-vault', ID);

function fixtureSession() {
  const file = path.join(dir, 'events.jsonl');
  return parseCopilotSession(fs.readFileSync(file, 'utf8'), file, ID, fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8'));
}

const pick = (works, run, key) => works.filter((w) => (w.run ?? '') === (run ?? '') && w.key === key);

test('a Copilot CLI vault tool is told apart by its server and tool fields, else by its joined name', () => {
  assert.equal(copilotVaultToolName({ mcpServerName: 'agent-vault', mcpToolName: 'vault_claim', toolName: 'agent-vault-vault_claim' }), 'claim');
  assert.equal(copilotVaultToolName({ mcpServerName: 'my-agent-vault', mcpToolName: 'vault_add_comment' }), 'add_comment');
  assert.equal(copilotVaultToolName({ mcpServerName: 'agent_vault', mcpToolName: 'vault_update_item' }), 'update_item');
  assert.equal(copilotVaultToolName({ mcpServerName: 'agent-vaultx', mcpToolName: 'vault_claim' }), undefined);
  assert.equal(copilotVaultToolName({ mcpServerName: 'todo-vault', mcpToolName: 'vault_claim' }), undefined, 'the personal vault');
  assert.equal(copilotVaultToolName({ mcpServerName: 'agent-vault', mcpToolName: 'vault_get_item' }), undefined, 'a read');
  assert.equal(copilotVaultToolName({ mcpServerName: 'agent-vault', mcpToolName: 'vault_create_item' }), undefined, 'creating owns nothing');
  // The separate fields win: a joined name never overrides a server they name as another.
  assert.equal(copilotVaultToolName({ mcpServerName: 'other', mcpToolName: 'vault_claim', toolName: 'agent-vault-vault_claim' }), undefined);
  // The joined name, when the fields are missing: `toolName` on tool.execution_start, `name` on a tool request.
  assert.equal(copilotVaultToolName({ toolName: 'agent-vault-vault_claim' }), 'claim');
  assert.equal(copilotVaultToolName({ name: 'agent-vault-vault_link_item' }), 'link_item');
  assert.equal(copilotVaultToolName({ toolName: 'my-agent-vault-vault_claim' }), 'claim');
  assert.equal(copilotVaultToolName({ toolName: 'agent-vaultx-vault_claim' }), undefined);
  assert.equal(copilotVaultToolName({ toolName: 'mcp__agent-vault__vault_claim' }), undefined, "Claude Code's form is not Copilot's");
  assert.equal(copilotVaultToolName({ toolName: 'bash' }), undefined);
  for (const bad of [undefined, null, 'agent-vault-vault_claim', 42, {}, { mcpServerName: 1, mcpToolName: 2 }]) {
    assert.equal(copilotVaultToolName(bad), undefined);
  }
});

test("a Copilot CLI session's vault writes are read from its own thread and its run, each under its thread", () => {
  const s = fixtureSession();
  const works = s.vaultWork;
  assert.ok(Array.isArray(works));
  // The claim, with its name and branch, and no run: announced twice (tool request and execution_start), the claim,
  // the comment and the `keys` comment are three writes under one name.
  const [claim] = pick(works, undefined, 'SYN-21').filter((w) => w.name === 'ext-worker@syn-copilot-branch');
  assert.equal(claim.claim, true);
  assert.equal(claim.branch, 'syn-copilot-branch');
  assert.equal(claim.run, undefined);
  assert.equal(claim.n, 3);
  // An unsigned status move counts as a write with no name.
  assert.deepEqual(pick(works, undefined, 'SYN-21').filter((w) => w.name === undefined).map((w) => w.n), [1]);
  // `keys` gives one entry per key; a bare-name update has no branch.
  assert.deepEqual(
    pick(works, undefined, 'SYN-22').map((w) => [w.name, w.branch]).sort(),
    [['ext-worker@syn-copilot-branch', 'syn-copilot-branch'], ['reviewer', undefined]],
  );
  // A refused claim (success: false) counts for nothing.
  assert.equal(pick(works, undefined, 'SYN-23').length, 0);
  // The run's signed comment carries the run's agent id.
  assert.deepEqual(pick(works, RUN, 'SYN-24').map((w) => [w.name, w.branch, w.n]), [['ext-worker@syn-copilot-sub', 'syn-copilot-sub', 1]]);
  assert.equal(pick(works, RUN, 'SYN-24')[0].at, Date.parse('2026-11-22T10:00:27.000Z'));
  // The joined-name fallback, with its arguments as a JSON string.
  assert.deepEqual(pick(works, undefined, 'SYN-27').map((w) => w.name), ['reviewer']);
  // A call with no completion, an unknown vault tool, the personal vault, arguments that are not an object, and a
  // malformed record are skipped, not thrown.
  for (const key of ['SYN-25', 'SYN-26', 'SYN-28', 'SYN-29']) {
    assert.equal(works.filter((w) => w.key === key).length, 0, key);
  }
  // The rest of the session is read as before.
  assert.equal(s.gitBranch, 'syn-copilot-branch');
  assert.equal(s.promptCount, 1);
  assert.equal(s.source, 'copilot-cli');
});

test('every other Copilot CLI fixture parses as before, with no vaultWork', () => {
  let seen = 0;
  for (const name of fs.readdirSync(fixtures).filter((n) => n.startsWith('copilot-cli') && n !== 'copilot-cli-vault')) {
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          walk(p);
        } else if (e.name === 'events.jsonl') {
          const yaml = path.join(d, 'workspace.yaml');
          const s = parseCopilotSession(fs.readFileSync(p, 'utf8'), p, path.basename(d), fs.existsSync(yaml) ? fs.readFileSync(yaml, 'utf8') : undefined);
          assert.equal(s.vaultWork, undefined, p);
          seen++;
        }
      }
    };
    walk(path.join(fixtures, name));
  }
  assert.ok(seen >= 5, `only ${seen} fixtures`);
});

test('add and settle: a call counts once however often it is announced, and a refused one never', () => {
  const calls = new VaultCalls();
  calls.add('a', 'claim', { key: 'XY-1', agent: 'w@b' }, 1);
  calls.add('a', 'claim', { key: 'XY-1', agent: 'w@b' }, 2);
  calls.settle('a', true);
  calls.add('a', 'claim', { key: 'XY-1', agent: 'w@b' }, 3);
  calls.settle('a', true);
  calls.add('b', 'claim', { key: 'XY-2', agent: 'w@b' }, 1);
  calls.settle('b', false);
  calls.add('c', undefined, { key: 'XY-3' }, 1);
  calls.settle('c', true);
  calls.settle(undefined, true);
  assert.deepEqual(calls.done(), [{ key: 'XY-1', name: 'w@b', branch: 'b', claim: true, at: 1, n: 1 }]);
});

test('a call whose result was an error still counts once when it comes back with a good result', () => {
  // A resumed Claude Code log can repeat a tool_use id with a later result.
  const claude = new VaultCalls();
  const part = { id: 't1', name: 'mcp__agent-vault__vault_claim', input: { key: 'XY-1', agent: 'w@b' } };
  claude.call(part, 1);
  claude.result({ tool_use_id: 't1', is_error: true });
  claude.call(part, 2);
  claude.result({ tool_use_id: 't1', content: '{}' });
  claude.call(part, 3);
  claude.result({ tool_use_id: 't1', content: '{}' });
  assert.deepEqual(claude.done(), [{ key: 'XY-1', name: 'w@b', branch: 'b', claim: true, at: 2, n: 1 }]);
  // The same through add and settle.
  const copilot = new VaultCalls();
  copilot.add('c1', 'claim', { key: 'XY-2', agent: 'w@b' }, 1);
  copilot.settle('c1', false);
  copilot.add('c1', 'claim', { key: 'XY-2', agent: 'w@b' }, 2);
  copilot.settle('c1', true);
  assert.deepEqual(copilot.done(), [{ key: 'XY-2', name: 'w@b', branch: 'b', claim: true, at: 2, n: 1 }]);
});

const item = (key, more = {}) => ({ key, status: 'todo', summary: `Synthetic ${key}`, type: 'task', ...more });

test("through SA-437's matching, the session owns its branch's item and the run owns its own", () => {
  const index = buildLinkIndex([
    item('SYN-21', { status: 'in_review', links: [{ type: 'url', target: 'https://github.com/o/r/tree/syn-copilot-branch', label: 'branch' }] }),
    item('SYN-22'),
    item('SYN-24', { assignee: 'ext-worker@syn-copilot-sub' }),
    item('SYN-27'),
  ]);
  const s = fixtureSession();
  const r = sessionItems(s, index);
  assert.deepEqual(
    r.owned.map((o) => [o.key, o.run, o.via, !!o.claimed]).sort(),
    [
      ['SYN-21', undefined, 'branch', true],
      ['SYN-24', RUN, 'branch', false],
    ].sort(),
  );
  assert.deepEqual(r.touched.map((t) => t.key).sort(), ['SYN-22', 'SYN-27']);
  // The row's chip and the run tab's chip, as for a Claude Code session.
  const top = sessionChip(r, index);
  assert.equal(top.primary.key, 'SYN-21');
  assert.deepEqual(top.owned.map((b) => b.key).sort(), ['SYN-21', 'SYN-24']);
  const run = sessionChip(r, index, RUN);
  assert.equal(run.primary.key, 'SYN-24');
  assert.deepEqual(run.owned.map((b) => b.key), ['SYN-24']);
});
