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

test('a comment\'s kind is read from a first line in a known form', () => {
  check('plan', ['PLAN', 'PLAN:', '# PLAN', '**PLAN**', 'PLAN (plan step, no code written)', '  PLAN  ']);
  check('approved', ['PLAN: approved', 'PLAN: approved with changes:', 'PLAN approved', '**PLAN: approved.**', 'PLAN: approved with changes', 'PLAN: approved. The build waits until the user answers.', 'PLAN: approved with one change. It holds.', 'PLAN: approved with changes (answers to the two questions):']);
  // The changes themselves are not read.
  check('approved', ['PLAN: approved with changes: do not touch the parser.', 'PLAN: approved with changes: keep it, but rename X', 'PLAN: approved with changes: ask the user before step 2.', 'PLAN: approved with changes: drop step 3']);
  check('changes', ['REVIEW: changes needed', 'Review: not ready. PR #12 at 1a2b3c4.', 'Review: not ready, a small round left.', 'Review 2: not ready.', 'Review: changes needed, on PR #12.', 'Review: not ready for merge. PR #12.', 'Review: not ready (PR #12, head 1a2b3c4). One point.', 'Review: not ready, for two small changes.']);
  check('ready', [
    'REVIEW: approve',
    'REVIEW: approve (recheck of PR #12)',
    'REVIEW: approve for PR #12 at 1a2b3c4. All is met.',
    'Review: ready. PR #12 at 1a2b3c4. It is fixed, but slowly.',
    'Review: ready for merge. PR #12, not merged.',
    'Review: ready for merge, then merged.',
    'Review of the fix round: ready for the user\'s merge decision. PR #12.',
    'Review: ready for merge, and merged: PR #12 at 1a2b3c4 into dev.',
    'Review: ready for merge (PR #12, head 1a2b3c4, CI green)',
    'Review: ready for merge at 1a2b3c4 (PR #12). All is met.',
    'Review of PR #12: ready.',
    'Review, round 2: ready.',
  ]);
  check('plan-ready', ['Review of the plan: ready', 'REVIEW of the PLAN: approve', 'Review of a plan: ready', 'Review 2 of the plan: ready. All is met.', 'Review of the plan for SA-12: ready', '**Review of the plan: ready**']);
  check('plan-changes', ['REVIEW of the PLAN: changes needed', 'Review of the plan: not ready.', 'Review of the plan: changes needed, two points.', 'Review of a plan: changes needed']);
  check('said', ['User, in chat: "merge 12".', 'User, in chat (2026-01-02): yes', 'User, in chat, 2026-01-02: "B".', 'User, in chat: not yet.', 'User, in chat (2026-01-02), asked whether to merge with one line not met: "Yes"', 'User, in chat (2026-01-02), picked B', 'User, in chat (2026-01-02, after the restart): "go"', 'User, in chat, 2026-01-02, on PR #12: "merge"']);
  check('released', ['Released in v0.4.1 (PR #12): https://example.com', 'Released in 0.9.12. See "Added".', 'Released in v0.4.1 (preview): https://example.com', 'Released in v0.4.1 (preview), PR #12: https://example.com', 'Released in v0.4.1, the first regular version since v0.3.0.'], 'release-manager');
  check('released', ['Released in v0.4.1'], 'release-manager@release-0.4.1');
});

test('a comment whose first line is in no known form has no kind', () => {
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
    'Review: ready for merge, subject to the user',
    'REVIEW: approve, provided CI passes',
    'REVIEW: approve, assuming CI passes',
    'Review: ready, with two fixes first',
    'Review: ready, as long as CI passes',
    'Review: ready as soon as CI is green',
    'Review: ready, one fix before the merge',
    'Review: ready? Not yet.',
    'Review: changes needed? No.',
    'Review of the plan: ready once the user answers',
    'Review of the plan: ready, with two fixes first',
    'Review of the plan: ready?',
    'Review of the plan: changes needed? No.',
    'PLAN: approved once the user answers.',
    'PLAN: approved, but not section 2.',
    'PLAN approved, pending the user',
    'PLAN: approved? Not yet.',
    'PLAN approved: no',
    'PLAN: approved, subject to the user',
    'PLAN: approved, with two fixes first',
    'PLAN: approved conditionally',
    'PLAN: approved in part',
    'PLAN: approved for section 1 only',
    'PLAN: approved, contingent on the user',
    'PLAN approved: false',
    'PLAN: approved with changes, once the user answers',
    'REVIEW: approve, needs one fix',
    'Review: ready, to be confirmed',
    'Review: ready for merge, contingent on CI',
    // A plan named in a way the rule doesn't know never reads as a PR's review.
    'Review of the plan v2: ready',
    'Review of the plan in SA-12: ready',
    'Review of SA-12\'s plan: ready',
    'Review of the plan v2: changes needed',
    'Review of the plan panel: ready',
    'Review of the plan\'s tests: ready',
    // A review that is still to come, or never came.
    'Review request: ready.',
    'Review cancelled: ready.',
    'Review requested: ready.',
    'Review of PR #12 requested: ready.',
    'Review of the plan requested: ready.',
    'User, in chat, has not answered yet.',
    'User, in chat (2026-01-02), hasn\u2019t answered: asked again.',
    'User, in chat, said nothing',
    'User, in chat, will be asked',
    'User, in chat, was asked and gave no answer.',
    'User approved this, in chat.',
    'User, asked in chat about it: no.',
    '> User, in chat: "yes"',
    'Released the lock.',
    'Release notes for v0.4.1',
  ]);
  check(undefined, ['Released in v0.4.1? Not yet', 'Released in v0.4.1: no', 'Released in v0.4.1 once the user approves.'], 'release-manager');
  // Another role notes a release it did not make.
  check(undefined, ['Released in v0.4.1'], 'orchestrator');
  check(undefined, ['Released in v0.4.1'], 'release-manager-helper');
  // Only the first line counts, and a HANDOFF is what the vault's own rule says is one.
  assert.equal(commentKind('A note\nREVIEW: approve', 'reviewer', false), undefined);
  assert.equal(commentKind('HANDOFF: a note', 'reviewer', false), undefined);
  assert.equal(commentKind('HANDOFF\nState: x', 'reviewer', true), 'handoff');
  assert.equal(commentKind('\r\nREVIEW: approve\r\nAll met.', 'reviewer', false), 'ready');
});
