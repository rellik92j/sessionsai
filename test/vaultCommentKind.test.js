// SA-664: what a comment on a vault item is, by its first line. The lines are synthetic, in the shapes agents write.
const test = require('node:test');
const assert = require('node:assert/strict');
const { commentKind } = require('../out/vaultCommentKind');

const check = (want, lines, author = 'orchestrator') => {
  for (const line of lines) {
    assert.equal(commentKind(`${line}\n\nSome more text.`, author, false), want, line);
    assert.equal(commentKind(line, author, false), want, `${line} (alone)`);
  }
};

test('a comment\'s kind is read from a first line that says it outright', () => {
  check('plan', ['PLAN', 'PLAN:', '# PLAN', '**PLAN**', 'PLAN (plan step, no code written)', '  PLAN  ']);
  check('approved', ['PLAN: approved', 'PLAN: approved with changes:', 'PLAN approved by the user (2026-01-02)', '**PLAN: approved.**']);
  check('changes', ['REVIEW: changes needed', 'Review: not ready. PR #12 at 1a2b3c4.', 'Review: not ready, a small round left.', 'Review 2: not ready.', 'Review: changes needed, on PR #12.']);
  check('ready', [
    'REVIEW: approve',
    'REVIEW: approve (recheck of PR #12)',
    'REVIEW: approve for PR #12 at 1a2b3c4. All is met.',
    'Review: ready. PR #12 at 1a2b3c4. It is fixed, but slowly.',
    'Review: ready for merge. PR #12, not merged.',
    'Review: ready for merge, then merged.',
    'Review of the fix round: ready for the user\'s merge decision. PR #12.',
  ]);
  check('said', ['User, in chat: "merge 12".', 'User, in chat (2026-01-02): yes', 'User, in chat, 2026-01-02: "B".']);
  check('released', ['Released in v0.4.1 (PR #12): https://example.com', 'Released in 0.9.12. See "Added".'], 'release-manager');
  check('released', ['Released in v0.4.1'], 'release-manager@release-0.4.1');
});

test('a comment whose kind isn\'t certain has none', () => {
  check(undefined, [
    '',
    'PR #12 is open.',
    // About a plan or a review, and not one.
    'PLAN read, not approved or sent back.',
    'PLAN: reviewed, and accepted apart from two questions.',
    'PLAN: not approved',
    'PLAN review: held for the user.',
    'Plan review: sound',
    'Planning notes',
    'Review of PR #12: every line is met.',
    'Review: incomplete',
    'Review: PR #12 is not ready.',
    'Reviewed and merged PR #12.',
    'Reviewer approved 1a2b3c4.',
    'Review: readying the build',
    'Review: approved, with one small commit before the merge.',
    // Ready, on a condition.
    'Review: ready for merge, with one line not met.',
    'Review: ready, but only after the rebase.',
    'Review: ready once CI is green',
    'User approved this, in chat.',
    'User, asked in chat about it: no.',
    '> User, in chat: "yes"',
    'Released the lock.',
    'Release notes for v0.4.1',
  ]);
  // Another role notes a release it did not make.
  check(undefined, ['Released in v0.4.1'], 'orchestrator');
  check(undefined, ['Released in v0.4.1'], 'release-manager-helper');
  // Only the first line counts, and a HANDOFF is what the vault's own rule says is one.
  assert.equal(commentKind('A note\nREVIEW: approve', 'reviewer', false), undefined);
  assert.equal(commentKind('HANDOFF: a note', 'reviewer', false), undefined);
  assert.equal(commentKind('HANDOFF\nState: x', 'reviewer', true), 'handoff');
  assert.equal(commentKind('\r\nREVIEW: approve\r\nAll met.', 'reviewer', false), 'ready');
});
