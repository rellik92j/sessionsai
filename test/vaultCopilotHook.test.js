// SA-888: the hook Add Agents to a Repo… offers for GitHub Copilot CLI. out/vaultCopilotHook.js, its commands run by the real
// shells of this computer, on calls as Copilot CLI 1.0.129 sends them. The offer itself is in vaultAgents.test.js, and
// scripts/check-copilot-ask-first.mjs has a real Copilot CLI run the hook.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { commandsProblem, namedRules, typedCommands } = require('../out/vaultAgentRules');
const { HOOK_FILE, hookOffer, hookText, readHook, shellCommands, writeHook } = require('../out/vaultCopilotHook');

const TEMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-copilot-hook-')));
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const OWN = ['git merge', 'gh pr merge', 'gh release create', 'npm publish', 'yarn publish', 'yarn npm publish', 'vsce publish', 'npx @vscode/vsce publish', 'cargo publish', 'twine upload'];
const NAMED = ['kubectl apply', 'psql', 'desk.mjs delete', 'schtasks /delete', 'reg delete HKLM\\Software\\x', 'wörk set', 'aws s3 rm'];

/** Ways to write those commands: the hook asks at each. */
const ASKS = [
  'git merge side', 'git merge', 'cd x && git merge side', 'cd x;git merge side', 'cd x\ngit merge side', 'cd x\n\ngit merge side', '(git merge side)', 'if ($?) { git merge side }',
  'git -C ../x merge side', 'git -C "C:/My Folder/x" merge side', 'git -C "C:\\My Folder\\x\\" merge side', "git -C '/my folder/x' merge side", 'git -C $(pwd) merge side',
  'git --no-pager merge side', 'git -c user.name="A B" -c user.email=x@y merge side', 'git -c "user.name=A B" merge side', 'git "-C" x "merge" side',
  '& "C:\\Program Files\\Git\\cmd\\git.exe" merge side', '& "git" merge side', '\\git merge side', 'GIT MERGE side', 'git\tmerge\tside',
  'sh -c "git merge side"', "sh -c 'git -C x merge side'", 'sh -c "git -C \\"my x\\" merge side"', 'git `\n merge side', 'git \\\n  -C x \\\n  merge side', 'git\\\n merge side',
  'gh pr merge 3 --squash', 'gh -R o/r pr merge 3', 'gh pr -R o/r merge 3', 'FOO=1 gh pr merge 3', '/usr/bin/gh pr merge 3', 'C:\\new\\tools\\gh.exe pr merge 3', 'bash <<EOF\ngh pr merge 3\nEOF', 'gh release create v1',
  'npm publish', 'npm --workspace a publish', 'npm.cmd publish', 'npm.ps1 publish', '\\npm publish', 'yarn publish', 'yarn npm publish', 'npx vsce publish', 'npx --yes @vscode/vsce publish', 'cargo publish', 'twine upload dist/*',
  'npx @vscode/vsce@latest publish', 'npx npm@latest publish', 'npx "npm@11.2.0" --access public publish', 'yarn workspace a publish', 'yarn --cwd x workspace @s/a publish --tag next', 'cargo +nightly publish', 'cargo +nightly --locked publish',
  'kubectl apply -f x', 'kubectl -n prod apply -f x', 'kubectl.exe apply', 'k=kubectl; $k apply', 'kubectl \\\n apply', 'node "x/desk.mjs" delete 4', 'psql -c "DELETE"', 'PGPASSWORD=x psql',
  'schtasks //delete //tn x', 'schtasks /delete /tn x', 'reg delete HKLM\\Software\\x', 'wörk set 1', 'aws --profile p s3 rm s3://x',
];
/** Others with some of the same words. */
const LEAVES = [
  'git status', 'git log --merges', 'git merge-base a b', 'git log --grep merge', 'git commit -m "how we merge here"', 'git branch --merged', 'git mergetool', 'legit merge', 'echo git; echo merge', 'cd C:\\new\\git && git status',
  'gh pr view 3 --json mergeable', 'gh pr comment 3 -b "will merge it"', 'gh release list', 'npm run publish-docs', 'npm test', 'npx npm@latest view publish-x', 'yarn workspace a build', 'yarn workspace a run publish-docs', 'yarn workspaces list && echo publish', 'cargo +nightly build', 'git clone git@example.com:o/merge merge', 'npm install -g x && echo publish',
  'kubectl get pods', 'node x/desk.mjs count', 'aws s3 ls', 'wörk get',
];

const windows = process.platform === 'win32';
/** Git's own bash on Windows, never WSL's. */
const gitBash = () => path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '..', '..', '..', 'bin', 'bash.exe');
/** The shells of this computer, each with what runs the hook's command in it. Bash gets it as a file: Git's bash on Windows changes backslashes on a command line. */
function shells(commands) {
  const { bash, powershell } = shellCommands(commands);
  const file = path.join(TEMP, `hook-${Math.random()}.sh`);
  fs.writeFileSync(file, bash);
  const exes = windows ? ['powershell.exe', 'pwsh.exe'].filter((exe) => !spawnSync(exe, ['-NoProfile', '-Command', 'exit'], { windowsHide: true }).error) : [];
  return [[windows ? gitBash() : 'bash', [file]], ...exes.map((exe) => [exe, ['-NoProfile', '-Command', powershell]])];
}
/** A call as the hook gets it. The folder has a named command in it, and what the call is for has the end of another. */
const callWith = (toolArgs) => JSON.stringify({ sessionId: 's', timestamp: 1, cwd: 'C:\\new\\psql', toolName: 'powershell', toolArgs });
const argsOf = (command) => ({ command, description: 'Check the pods before we apply' });
const call = (command) => callWith(argsOf(command));
/** The same with its arguments as a JSON string, as GitHub's docs show them (SA-901). */
const callAsString = (command) => callWith(JSON.stringify(argsOf(command)));
const run = ([exe, args], input) =>
  new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true });
    let [out, err] = ['', ''];
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.on('error', () => undefined);
    child.on('error', reject);
    child.on('close', (code) => resolve({ out: out.trim(), err, code }));
    child.stdin.end(input);
  });
/** What `shell` answers to each of `inputs`, some at a time. */
async function answers(shell, inputs) {
  const all = [];
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < inputs.length) {
      const i = next++;
      all[i] = await run(shell, inputs[i]);
    }
  }));
  return all;
}

test("in this computer's own shells the hook asks at every way to write the commands, and leaves others alone, with the arguments as an object and as a JSON string", async () => {
  for (const shell of shells({ own: OWN, named: NAMED })) {
    for (const [form, as] of [['object', call], ['string', callAsString]]) {
      const got = await answers(shell, [...ASKS, ...LEAVES].map(as));
      assert.deepEqual(got.filter((g) => g.code || g.err), [], `${shell[0]}, ${form}`);
      const asks = got.map(({ out }) => (out ? JSON.parse(out).permissionDecision : 'nothing'));
      assert.deepEqual(ASKS.filter((_, i) => asks[i] !== 'ask'), [], `${shell[0]} doesn't ask, ${form}`);
      assert.deepEqual(LEAVES.filter((_, i) => asks[ASKS.length + i] !== 'nothing'), [], `${shell[0]} asks, ${form}`);
      assert.match(JSON.parse(got[0].out).permissionDecisionReason, /sessionsai-ask-first\.json/);
    }
  }
});

test('a call of another shape is searched whole, and a long command is searched well within the time the hook has', async () => {
  const other = JSON.stringify({ tool_input: JSON.stringify({ command: 'cd x; git -C y merge side' }) });
  const long = ['git -c a kubectl aws s3 '.repeat(9000), `git ${'-c a=b \\\n '.repeat(20000)}x`, `git ${'-\\'.repeat(60000)}`, `git ${'-c "a" '.repeat(15000)}`, 'git -c '.repeat(12000), 'yarn workspace '.repeat(6000), 'npm@'.repeat(20000), 'cargo +x '.repeat(9000)];
  for (const shell of shells({ own: OWN, named: NAMED })) {
    assert.match((await run(shell, other)).out, /"ask"/, shell[0]);
    const start = Date.now();
    const got = await answers(shell, long.map(call));
    assert.deepEqual(got.map(({ out, code }) => [out, code]), long.map(() => ['', 0]), shell[0]);
    assert.ok(Date.now() - start < 45_000, `${shell[0]} took ${Date.now() - start} ms`);
  }
});

test("a rule of Claude Code's that the hook has no command for is told, going by its words", async () => {
  const covered = ['Bash(git merge *)', 'PowerShell(gh pr merge)', 'Bash(git * merge *)', 'Bash(npm publish --tag next *)', 'Bash(npx vsce publish *)', ...['kubectl apply', 'psql', 'schtasks /delete', 'reg delete HKLM\\Software\\x', 'wörk set'].flatMap(namedRules), 'Bash(kubectl apply -f x)', 'Bash(KUBECTL applyx apply)', 'PowerShell(a "b" kubectl -n "c d" apply)'];
  const left = ['Bash', 'PowerShell(*)', 'Bash(npm run release *)', 'Bash(kubectl *)', 'Bash(kubectl applyx)', 'Bash(apply kubectl)', 'Bash(kubectl "apply")', 'Bash(*kubectl* delete *)', 'Bash(git push *)', `Bash(git merge ${'x'.repeat(600)})`];
  const { leftOut } = await hookOffer({ repo: folder(), git: 'none' }, { own: OWN, named: NAMED, shellAsks: [...covered, ...left] }, saved);
  assert.deepEqual(leftOut, left);
  assert.deepEqual((await offerIn(folder(), OWN)).leftOut, []);
});

test('made-up rules in the settings, as in a cloned repo, do not hold the extension up', async () => {
  // Of a named command with many words that the rules repeat. With one pattern for it all, six words took over 30 s.
  const named = [6, 7, 30].map((n) => `aaa ${'a '.repeat(n - 2)}zz`);
  const full = (start, unit) => `Bash(${(start + unit.repeat(500)).slice(0, 490)})`;
  const repeats = full('aaa ', 'a ');
  // Runs that SessionsAI's own commands are slow to be looked for in, thousands of each.
  const many = [['yarn workspace ', '`'], ['yarn workspace ', '\\'], ['', 'git -c '], ['git ', 'gh +'], ['aaa ', 'a ']].flatMap(([start, unit]) => Array.from({ length: 1000 }, (_, i) => full(`${i} ${start}`, unit)));
  const begun = Date.now();
  const { leftOut } = await hookOffer({ repo: folder(), git: 'none' }, { own: OWN, named, shellAsks: [...named.flatMap(namedRules), repeats, ...many] }, saved);
  const took = Date.now() - begun;
  assert.deepEqual(leftOut, [repeats, ...many]);
  assert.ok(took < 15_000, `took ${took} ms`);
});

test('the bash command asks when grep fails, as with a pattern it does not take', async () => {
  const { bash } = shellCommands({ own: ['git merge'], named: [] });
  const broken = path.join(TEMP, 'broken.sh');
  fs.writeFileSync(broken, bash.replace("-Eiq '", "-Eiq '((("));
  const { out } = await run([windows ? gitBash() : 'bash', [broken]], call('git status'));
  assert.equal(JSON.parse(out).permissionDecision, 'ask');
});

test('the PowerShell command has no double quote, which Copilot CLI takes out in the sandbox, and neither has a line end or a limit macOS refuses', () => {
  const typed = 'kubectl apply, psql, npm run db:migrate, az vm delete, terraform apply -auto-approve, wörk set, schtasks /delete /tn desk /f, reg delete HKLM\\Software\\x, robocopy C:\\old\\ D:\\new, docker push registry.io/app, c++filt x';
  assert.equal(commandsProblem(typed), undefined);
  const { bash, powershell } = shellCommands({ own: OWN, named: typedCommands(typed) });
  assert.doesNotMatch(powershell, /["\n]/);
  assert.doesNotMatch(bash, /\n/);
  for (const [, most] of bash.matchAll(/\{\d*,?(\d+)\}/g)) assert.ok(Number(most) <= 255, most);
});

test('the file: one hook for the tools that run or type a command, with its commands in plain words, and read back whatever its line ends', () => {
  const text = hookText({ own: OWN, named: NAMED });
  const { version, hooks } = JSON.parse(text);
  const [hook] = hooks.preToolUse;
  assert.deepEqual([version, Object.keys(hooks), hooks.preToolUse.length, hook.type, hook.timeoutSec], [1, ['preToolUse'], 1, 'command', 60]);
  for (const [tool, asks] of [['bash', true], ['powershell', true], ['write_bash', true], ['write_powershell', true], ['view', false], ['read_bash', false]]) assert.equal(new RegExp(`^(?:${hook.matcher})$`).test(tool), asks, tool);
  // What finds `vsce publish` finds the longer ones too.
  const own = OWN.filter((c) => c !== 'yarn npm publish' && !c.startsWith('npx'));
  assert.deepEqual([hook.env.SESSIONSAI_ASKS_BEFORE, hook.env.SESSIONSAI_ASKS_BEFORE_NAMED], [own.join(', '), NAMED.join(', ')]);
  for (const same of [text, `\uFEFF${text.replace(/\n/g, '\r\n')}`, JSON.stringify(JSON.parse(text), null, 4)]) {
    const { own: o, named, unchanged } = readHook(same);
    assert.deepEqual([o, named, unchanged], [own, NAMED, true]);
  }
  assert.equal(readHook(text.replace('60', '30')).unchanged, false);
  for (const none of ['', 'no JSON', 'null', '{}', '{"hooks":{"preToolUse":[null]}}', text.replace(/SESSIONSAI_ASKS/g, 'ASKS')]) assert.equal(readHook(none), undefined, none);
  // A list nobody could have had SessionsAI write is not taken over into the next file.
  for (const odd of ["git merge'; calc; '", 'git', 'rm $(x)']) assert.equal(readHook(text.replace(`"${own.join(', ')}"`, JSON.stringify(odd))), undefined, odd);
  assert.equal(readHook(text.replace('kubectl apply, psql', 'kubectl apply, a|b')), undefined);
});

const saved = () => false;
let made = 0;
function folder(files = {}) {
  const repo = path.join(TEMP, `f${++made}`);
  fs.mkdirSync(repo);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  }
  return repo;
}
const offerIn = (repo, own, named = [], unsaved = saved) => hookOffer({ repo, git: 'none' }, { own, named }, unsaved);

test("what is offered: nothing where nothing is wanted or it is all there, and today's hook in place of an older one of SessionsAI", async () => {
  assert.equal(await offerIn(folder(), []), undefined);
  const repo = folder({ 'other.txt': '' });
  const offer = await offerIn(repo, ['npm publish'], ['psql']);
  assert.deepEqual([offer.file, offer.there, offer.isNew, offer.refused, offer.git], [path.join(repo, HOOK_FILE), false, true, undefined, { kind: 'none' }]);
  assert.equal(await writeHook(repo, offer, saved), undefined);
  assert.equal(fs.readFileSync(offer.file, 'utf8'), offer.text);
  assert.deepEqual(fs.readdirSync(path.dirname(offer.file)), ['sessionsai-ask-first.json']);
  for (const [own, named, there] of [[['npm publish'], ['psql'], true], [['npm publish'], [], true], [['npm publish', 'cargo publish'], [], false], [['yarn npm publish'], [], true], [['npm publish'], ['desk set'], false]]) {
    assert.equal((await offerIn(repo, own, named)).there, there, `${own}; ${named}`);
  }
  // As another version might have written it: its checksum is right, and its search is another.
  const old = JSON.parse(offer.text);
  old.hooks.preToolUse[0].bash = 'true';
  delete old.hooks.preToolUse[0].env.SESSIONSAI_CHECKSUM;
  old.hooks.preToolUse[0].env.SESSIONSAI_CHECKSUM = require('node:crypto').createHash('sha256').update(JSON.stringify(old)).digest('hex').slice(0, 16);
  fs.writeFileSync(offer.file, JSON.stringify(old));
  const newer = await offerIn(repo, ['npm publish']);
  assert.deepEqual([newer.there, newer.isNew, newer.refused, newer.commands.named], [false, false, undefined, ['psql']]);
  assert.equal(await writeHook(repo, newer, saved), undefined);
  assert.equal(fs.readFileSync(offer.file, 'utf8'), offer.text);
  // Changed by hand, it is the user's: fine where it lists it all, and else left alone.
  const theirs = offer.text.replace('60', '30');
  fs.writeFileSync(offer.file, theirs);
  assert.deepEqual(await offerIn(repo, ['npm publish']).then(({ there, refused }) => [there, refused]), [true, undefined]);
  const more = await offerIn(repo, ['npm publish'], ['desk set']);
  assert.deepEqual([more.there, more.refused], [false, { why: 'was changed since SessionsAI wrote it' }]);
  assert.deepEqual(await writeHook(repo, more, saved), more.refused);
  assert.equal(fs.readFileSync(offer.file, 'utf8'), theirs);
});

test('a file that can not be written is refused, and one that changed since the offer is read again', async () => {
  const elsewhere = folder();
  for (const linked of ['.github', '.github/hooks']) {
    const repo = folder();
    fs.mkdirSync(path.dirname(path.join(repo, linked)), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(repo, linked), 'junction');
    const offer = await offerIn(repo, ['git merge']);
    assert.equal(offer.refused?.why, `can't be there: ${path.join(repo, linked)} is a link or no folder`);
    assert.deepEqual(await writeHook(repo, offer, saved), offer.refused);
  }
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.match((await offerIn(folder({ '.github': 'a file' }), ['git merge'])).refused.why, /is a link or no folder/);
  const repo = folder();
  assert.equal((await offerIn(repo, ['git merge'], [], () => true)).refused.why, 'has changes in an editor that are not saved');

  const offer = await offerIn(repo, ['git merge']);
  fs.mkdirSync(path.dirname(offer.file), { recursive: true });
  fs.writeFileSync(offer.file, hookText({ own: ['cargo publish'], named: [] }));
  assert.equal(await writeHook(repo, offer, saved), undefined);
  assert.deepEqual(readHook(fs.readFileSync(offer.file, 'utf8')).own, ['cargo publish', 'git merge'], 'a command that came in meanwhile is lost');
  fs.writeFileSync(offer.file, '{}');
  assert.match((await writeHook(repo, offer, saved)).why, /is not as SessionsAI writes it/);
  assert.equal(fs.readFileSync(offer.file, 'utf8'), '{}');
});
