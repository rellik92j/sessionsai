// What a Copilot CLI permission card in Chat here (SA-390) shows and offers, the files its diff opens on, and how the
// transcript reads a call the user denied. Requests are the shapes Copilot CLI 1.0.123's type files give, and for an edit
// of an existing file the ones it sent (test/fixtures/copilot-runtime/edit-rejected.json); text, ids and paths are
// synthetic.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { renderLive, COPILOT_SPEAKER } = require('../out/chatView');
const { copilotFiles, copilotProposal } = require('../out/proposedEdit');
const { COPILOT_DENY_FEEDBACK, copilotDenial, ENDED_DENY_MESSAGE } = require('../out/denyMessages');
const { parseCopilotTranscript } = require('../out/copilotCliParser');

/** The card of `ask` as the tab draws it, waiting unless `extra` says otherwise. */
function draw(ask, { copilot = {}, diff, ...extra } = {}) {
  const files = copilotFiles(ask);
  const piece = { kind: 'permission', id: 1, requestId: 'r1', toolName: 'the_tool', input: ask, state: 'pending', ...extra, copilot: { kind: ask.kind, ...(files ? { files } : {}), ...copilot } };
  return renderLive([piece], true, [], COPILOT_SPEAKER, undefined, undefined, false, () => diff);
}
const rejected = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-runtime', 'edit-rejected.json'), 'utf8')).turn;
const has = (html, ...texts) => texts.forEach((t) => assert.ok(html.includes(t), `missing ${t} in ${html}`));
const lacks = (html, ...texts) => texts.forEach((t) => assert.ok(!html.includes(t), `unexpected ${t} in ${html}`));

test('a write shows its path and its diff without the header, and offers View diff but no edit or Always allow', () => {
  const ask = { kind: 'write', fileName: 'a.txt', diff: 'diff --git a/a.txt b/a.txt\nindex 1..2\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-<old>\n+new\n', fileEdits: [{ before: { path: 'a.txt', content: '<old>' }, after: { path: 'a.txt', content: 'new' } }] };
  const html = draw(ask, { copilot: { session: { keys: ['write'], text: "file edits in the session's folder" } } });
  has(html, 'Copilot wants to use <strong>the_tool</strong>', '<span>a.txt</span>', '-&lt;old&gt;\n+new', 'data-perm-diff="view"', 'data-perm="session"', 'Decline it: Copilot carries on without it', 'data-deny-note');
  lacks(html, 'diff --git', 'data-perm-diff="edit"', 'data-perm="project"', 'Claude', 'settings files');
});

test('every path a write names shows, a move target included, and several files say so on the button', () => {
  const ask = {
    kind: 'write',
    fileName: 'a.txt',
    diff: '',
    fileEdits: [
      { before: { path: 'a.txt', content: 'x' }, after: { path: 'moved/a.txt', content: 'x' } },
      { after: { path: 'b.txt', content: 'y' } },
    ],
  };
  has(draw(ask), '<span>a.txt</span>', '<span>moved/a.txt</span>', '<span>b.txt</span>', 'View 2 diffs');
  // With another file's header further down the diff keeps every line, since only they say whose a hunk is.
  has(draw({ ...ask, diff: 'diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n+x\ndiff --git a/b.txt b/b.txt\n@@ -1 +1 @@\n+y' }), 'diff --git a/a.txt', 'diff --git a/b.txt');
});

test('an edit as Copilot CLI 1.0.123 asks for it shows its path once, and its diff without the header that repeats it', () => {
  const html = draw(rejected.find((e) => e.type === 'permission.requested').data.permissionRequest);
  has(html, '<span>C:\\work\\proj\\notes.txt</span>', '-blue\n+green', 'View diff');
  lacks(html, 'C:/work', 'diff --git', 'does not understand');
});

test('a new file as Copilot CLI 1.0.123 asks for it shows no header, with View diff and no warning, fileEdits or not', () => {
  const fileName = 'C:\\work\\proj\\new.txt';
  const spelled = 'C:/work/proj/new.txt';
  const ask = {
    kind: 'write',
    fileName,
    diff: `\ndiff --git a/${spelled} b/${spelled}\ncreate file mode 100644\nindex 0000000..0000000\n--- a/dev/null\n+++ b/${spelled}\ncopilot:whole-file-v1\n@@ -1,0 +1,1 @@\n+hi\n\n`,
    newFileContents: 'hi\n',
    fileEdits: [{ after: { path: fileName, content: 'hi\n' } }],
  };
  for (const fileEdits of [ask.fileEdits, undefined]) {
    const html = draw({ ...ask, fileEdits });
    has(html, `<span>${fileName}</span>`, '+hi', 'View diff');
    lacks(html, 'whole-file-v1', 'create file mode', 'diff --git', spelled, 'does not understand');
  }
});

test('a file on a network share is on its card once, with View diff, whichever of its first slashes the diff has', (t) => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', real));
  Object.defineProperty(process, 'platform', { ...real, value: 'win32' });
  const file = '\\\\server\\share\\proj\\a.txt';
  const fileEdits = [{ before: { path: file, content: 'a' }, after: { path: file, content: 'b' } }];
  for (const lead of ['//', '/', '']) {
    const spelled = `${lead}server/share/proj/a.txt`;
    const diff = `diff --git a/${spelled} b/${spelled}\n--- a/${spelled}\n+++ b/${spelled}\n@@ -1 +1 @@\n-a\n+b\n`;
    const html = draw({ kind: 'write', fileName: file, diff, fileEdits });
    assert.equal(html.split('class="perm-path"').length - 1, 1, html);
    has(html, `<span>${file}</span>`, 'data-perm-diff');
    lacks(html, 'does not understand');
    const more = draw({ kind: 'write', fileName: file, diff: diff + diff.replace(/share/g, 'other'), fileEdits });
    has(more, '<span>//server/other/proj/a.txt</span>');
    lacks(more, 'data-perm-diff');
  }
});

test('with good fileEdits, a diff that names one more file takes View diff away, and the card shows that file', () => {
  const a = { path: 'a.txt', content: 'a' };
  const ask = { kind: 'write', fileName: 'a.txt', diff: '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n', fileEdits: [{ before: a, after: { ...a, content: 'b' } }] };
  has(draw(ask), 'View diff');
  const more = draw({ ...ask, diff: `${ask.diff}--- a//elsewhere/b.txt\n+++ b//elsewhere/b.txt\n@@ -1 +1 @@\n-c\n+d\n` });
  has(more, '<span>a.txt</span>', '<span>/elsewhere/b.txt</span>', '+++ b//elsewhere/b.txt');
  lacks(more, 'data-perm-diff');
});

test('a header that may name a file at the root stays on the card, with the warning', () => {
  const html = draw({ kind: 'write', fileName: '/w/proj/a.txt', newFileContents: 'b', diff: '--- a/etc/x\n+++ b/etc/x\n@@ -1 +1 @@\n-a\n+b\n' });
  has(html, '<span>/w/proj/a.txt</span>', '<span>etc/x</span>', '+++ b/etc/x', 'does not understand');
  lacks(html, 'data-perm-diff');
});

const noEdits = (diff) => ({ kind: 'write', fileName: 'a.txt', newFileContents: 'b', diff });

test('with no fileEdits, the card shows where a moved file comes from, which only the diff names', () => {
  const moved = draw(noEdits('diff --git a/a.txt b/a.txt\nsimilarity index 90%\nrename from /elsewhere/old.txt\nrename to a.txt\n@@ -1 +1 @@\n-a\n+b\n'));
  // The header stays: it says which path is which. View diff would show one file of the two, so it is not offered.
  has(moved, '<span>a.txt</span>', '<span>/elsewhere/old.txt</span>', 'rename from /elsewhere/old.txt');
  lacks(moved, 'data-perm-diff');
});

test('with no fileEdits, the card shows a second file, which only the diff names', () => {
  const two = draw(noEdits('--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n--- a/dev/null\n+++ b//elsewhere/new.txt\n@@ -0,0 +1 @@\n+c\n'));
  has(two, '<span>a.txt</span>', '<span>/elsewhere/new.txt</span>', '+++ b//elsewhere/new.txt');
  lacks(two, '<span>dev/null</span>', 'data-perm-diff');
});

test('a file named in a way not understood says so, and shows what Copilot CLI sent', () => {
  has(draw({ kind: 'write', fileName: 'a.txt', diff: '', fileEdits: [{ after: { uri: 'file:///elsewhere/b.txt' } }] }), '<span>a.txt</span>', 'does not understand', 'file:///elsewhere/b.txt');
  has(draw({ kind: 'write', fileName: 'a.txt', diff: '--- a/a.txt\n+++ b/a.txt\nmoved to: /elsewhere/b.txt\n@@ -1 +1 @@\n-a\n+b\n' }), 'does not understand', 'moved to: /elsewhere/b.txt');
});

test('a write with no whole text has no View diff; one with nothing to show says so', () => {
  const html = draw({ kind: 'write', fileName: 'a.bin', diff: '+hi' });
  has(html, '+hi');
  lacks(html, 'data-perm-diff', 'did not say');
  has(draw({ kind: 'write', fileName: 'a.bin' }), 'did not say what the change is');
});

test('a command shows whole, with its warning and a request to leave the sandbox, permissive or not', () => {
  const command = `echo ${'x'.repeat(5000)} && echo the-end`;
  has(draw({ kind: 'shell', fullCommandText: command, warning: 'Deletes <files>.' }), 'x'.repeat(5000), 'the-end', 'Deletes &lt;files&gt;.');
  const leaves = 'Asks to leave the sandbox. If you allow it, this can run with your full access to the computer.';
  has(draw({ kind: 'shell', fullCommandText: 'a', requestSandboxBypass: true, requestSandboxBypassReason: 'needs the network' }), `${leaves} Copilot CLI&#39;s reason: needs the network`);
  for (const more of [{ requestSandboxBypass: true, requestSandboxPermissive: true }, { requestSandboxPermissive: true }]) {
    has(draw({ kind: 'shell', fullCommandText: 'a', ...more }), leaves);
  }
  for (const no of [false, null, undefined]) {
    lacks(draw({ kind: 'shell', fullCommandText: 'a', requestSandboxBypass: no, requestSandboxPermissive: no }), 'leave the sandbox');
  }
});

test('the other kinds show what they ask for, and one not known here shows as JSON', () => {
  has(draw({ kind: 'read', path: '/elsewhere/x.txt' }, { blockedPath: '/elsewhere/x.txt' }), '/elsewhere/x.txt', 'Outside the folders it may use');
  has(draw({ kind: 'url', url: 'https://example.com/a?b=1&c' }), 'https://example.com/a?b=1&amp;c');
  has(draw({ kind: 'mcp', serverName: 'srv', toolName: 'do_it', toolTitle: 'Do it', args: { key: '<v>' }, readOnly: true }), 'Do it, from the MCP server srv (it says it only reads)', '&lt;v&gt;');
  has(draw({ kind: 'custom-tool', toolName: 't', toolDescription: 'Does a thing', args: { n: 1 } }), 'Does a thing', '&quot;n&quot;: 1');
  has(draw({ kind: 'memory', fact: 'Uses tabs' }), 'Uses tabs');
  has(draw({ kind: 'hook', toolName: 'view', hookMessage: 'Check first', toolArgs: { path: 'p' } }), 'Check first', '&quot;path&quot;: &quot;p&quot;', 'If you allow it, Copilot CLI asks nothing more about this call, also when it goes outside');
  has(draw({ kind: 'something-new', target: '<thing>' }), '&lt;thing&gt;');
  // A known kind with a field missing falls back to JSON too, rather than an empty card.
  has(draw({ kind: 'shell', script: 'rm it' }), 'rm it');
});

test('a subagent, a mode that answered, a note and a diff problem each say so', () => {
  has(draw({ kind: 'read', path: 'x' }, { copilot: { subagent: true } }), 'A Copilot subagent wants to use');
  has(draw({ kind: 'read', path: 'x' }, { state: 'allowed', copilot: { byMode: 'all' } }), 'Allowed by the mode you picked: Allow all tools');
  has(draw({ kind: 'read', path: 'x' }, { state: 'denied', copilot: { byMode: 'read' } }), 'Declined by the mode you picked: Read only');
  has(draw({ kind: 'read', path: 'x' }, { state: 'denied', note: 'Use <b>' }), 'Denied', 'Use &lt;b&gt;');
  has(draw({ kind: 'write', fileName: 'a', fileEdits: [{ after: { path: 'a', content: '' } }] }, { diff: { editing: false, problem: 'the file has changed' } }), 'the file has changed');
});

test("a write's files: edited, new, deleted and moved; none when any entry is not understood", () => {
  const f = (fileEdits, more = {}) => copilotFiles({ kind: 'write', fileName: 'a', fileEdits, ...more });
  const a = { path: 'a', content: '1' };
  const b = { path: 'b', content: '2' };
  assert.deepEqual(f([{ before: a, after: { ...a, content: '2' } }]), [{ file: 'a', before: '1', after: '2' }]);
  assert.deepEqual(f([{ after: b }]), [{ file: 'b', after: '2' }]);
  assert.deepEqual(f([{ before: a }]), [{ file: 'a', before: '1', after: '' }]);
  assert.deepEqual(f([{ before: a, after: b }]), [{ file: 'a', before: '1', after: '2' }]);
  for (const bad of [[{}], [null], [{ after: b }, { before: a, after: { path: 'a' } }], [{ after: { content: 'x' } }]]) {
    assert.equal(f(bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(f(undefined, { newFileContents: 'n' }), [{ file: 'a', after: 'n' }]);
  assert.equal(f(undefined), undefined);
  assert.equal(copilotFiles({ kind: 'shell', fileEdits: [{ after: b }] }), undefined);
});

test('a proposal says when the file is no longer what Copilot planned from; line endings alone do not count', () => {
  const edit = { file: 'a', before: '1\n2\n', after: '3\n' };
  assert.deepEqual(copilotProposal(edit, '1\r\n2\r\n'), { content: '3\n', problem: undefined });
  assert.match(copilotProposal(edit, 'other').problem, /changed/);
  assert.match(copilotProposal(edit, undefined).problem, /does not exist/);
  assert.equal(copilotProposal({ file: 'a', after: 'x' }, undefined).problem, undefined);
  assert.match(copilotProposal({ file: 'a', after: 'x' }, '').problem, /already exists/);
});

test('a rejected call reads as declined by the user, with their note but not the fixed feedback; other errors do not', () => {
  const said = (f) => `The user rejected this tool call. User feedback: ${f}`;
  assert.deepEqual(copilotDenial('denied', said('Use b.txt\ninstead')), { note: 'Use b.txt\ninstead' });
  assert.deepEqual(copilotDenial('rejected', said('No')), { note: 'No' });
  assert.deepEqual(copilotDenial(undefined, said('No')), { note: 'No' });
  assert.deepEqual(copilotDenial('denied', said(COPILOT_DENY_FEEDBACK)), {});
  assert.deepEqual(copilotDenial('denied', said(ENDED_DENY_MESSAGE)), {});
  assert.deepEqual(copilotDenial('rejected', 'The user rejected this tool call.'), {});
  assert.deepEqual(copilotDenial('rejected', 'worded anew'), {});
  assert.equal(copilotDenial('denied', 'Permission denied and could not request permission from user.'), undefined);
  assert.equal(copilotDenial('failure', 'ENOENT'), undefined);

  const rec = (type, data, i) => JSON.stringify({ type, data, id: `e${i}`, timestamp: `2026-12-01T10:00:0${i}.000Z` });
  const call = (id) => ({ toolCallId: id, name: 'apply_patch', arguments: '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch\n' });
  const log = [
    rec('session.start', { sessionId: 's', version: 1, producer: 'copilot-agent', context: { cwd: '/w' } }, 0),
    rec('user.message', { content: 'Write it' }, 1),
    rec('assistant.message', { messageId: 'm', content: '', toolRequests: [call('c1'), call('c2')] }, 2),
    rec('tool.execution_complete', { toolCallId: 'c1', success: false, error: { code: 'denied', message: said('Not that file') } }, 3),
    rec('tool.execution_complete', { toolCallId: 'c2', success: false, error: { code: 'denied', message: 'Permission denied.' } }, 4),
  ].join('\n');
  const results = JSON.stringify(parseCopilotTranscript(log, {}));
  assert.equal(results.match(/"declined":true/g)?.length, 1);
  assert.match(results, /"declinedBy":"user","note":"Not that file"/);

  const real = [JSON.parse(log.split('\n')[0]), ...rejected].map((r, i) => JSON.stringify({ timestamp: `2026-12-01T10:00:${10 + i}.000Z`, ...r })).join('\n');
  assert.match(JSON.stringify(parseCopilotTranscript(real, {})), /"declined":true,"declinedBy":"user","note":"Make it pink instead\."/);
});
