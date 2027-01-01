// SA-600: the permission rules Add Agents to a Repo… offers. out/vaultAgentRules.js, in throwaway repos with a Git config of
// the test's own. The offer itself, with a fake vscode module, is in vaultAgents.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { addRules, commandsProblem, githubCommands, namedBefore, namedRules, publishCommands, ruleOffer, rulesFor, rulesJson, typedCommands, withRules } = require('../out/vaultAgentRules');
const { carriedSettings } = require('../out/workerSettings');

const TEMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-agent-rules-')));
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TEMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Synthetic Person\n email = person@example.com\n[init]\n defaultBranch = main\n');
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let made = 0;
/** A repo whose one commit has `files` ({ 'relative/path': text }), and `later` added after it. */
function repoWith(files = { 'app.js': 'v1' }, later = {}) {
  const dir = path.join(TEMP, `r${++made}`);
  const put = (all) => {
    for (const [rel, text] of Object.entries(all)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
  };
  put(files);
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'first');
  put(later);
  return dir;
}
const SETTINGS = '.claude/settings.json';
const saved = () => false;
const RULES = ['Bash(gh pr merge *)', 'PowerShell(gh pr merge *)'];
const BASE = githubCommands({ git: 'commits', remote: true }).flatMap(rulesFor);
/** `repo` as a place with a remote, for which every rule fits. */
const at = (repo) => ({ repo, git: 'commits', remote: true });

// ------------------------------------------------------------------ which rules

test('the rules: merging and releasing for both tools, and publishing by what is at the root', async () => {
  assert.deepEqual(BASE, ['Bash(gh pr merge *)', 'PowerShell(gh pr merge *)', 'Bash(gh release create *)', 'PowerShell(gh release create *)']);
  const ext = '\uFEFF{"engines":{"vscode":"^1.90.0"}}';
  const python = ['twine upload', 'uv publish', 'poetry publish'];
  for (const [files, commands] of [
    [{ 'README.md': '', 'sub/package.json': '{}', 'yarn.lock': '' }, []],
    [{ 'package.json': '{}' }, ['npm publish']],
    [{ 'package.json': 'not json', 'pnpm-lock.yaml': '' }, ['npm publish', 'pnpm publish']],
    [{ 'package.json': '{"engines":null}', 'yarn.lock': '' }, ['npm publish', 'yarn publish', 'yarn npm publish']],
    [{ 'package.json': ext }, ['npm publish', 'vsce publish', 'npx vsce publish', 'npx @vscode/vsce publish', 'ovsx publish']],
    [{ 'Cargo.toml': '' }, ['cargo publish']],
    [{ 'pyproject.toml': '' }, python],
    [{ 'setup.py': '' }, python],
  ]) {
    const repo = repoWith(files);
    assert.deepEqual(await publishCommands(repo), commands, JSON.stringify(files));
    const offer = await ruleOffer(at(repo), saved);
    assert.deepEqual([offer.missing, offer.publishes, offer.isNew, offer.refused], [[...BASE, ...commands.flatMap(rulesFor)], commands.length > 0, true, undefined]);
  }
});

test('the rules by place: no merge without a remote, and without Git only publishing, with Git not asked', async () => {
  const repo = repoWith({ 'package.json': '{}' });
  const commands = async (place) => (await ruleOffer({ repo, ...place }, saved)).missing.filter((r) => r.startsWith('Bash')).map((r) => r.slice(5, -3));
  assert.deepEqual(await commands({ git: 'commits', remote: true }), ['gh pr merge', 'gh release create', 'npm publish']);
  assert.deepEqual(await commands({ git: 'empty', remote: false }), ['gh release create', 'npm publish']);
  assert.deepEqual(await commands({ git: 'none', remote: false }), ['npm publish']);
  const plain = path.join(TEMP, `r${++made}`);
  fs.mkdirSync(plain);
  const { PATH } = process.env;
  process.env.PATH = plain;
  try {
    const offer = await ruleOffer({ repo: plain, git: 'none', remote: false }, saved);
    assert.deepEqual([offer.wanted, offer.missing, offer.git], [0, [], { kind: 'none' }]);
  } finally {
    process.env.PATH = PATH;
  }
});

test('a rule that is there in either settings file, also written with :*, is not offered again', async () => {
  const ask = (...rules) => JSON.stringify({ permissions: { ask: rules } });
  const missing = async (shared, local) => {
    const offer = await ruleOffer(at(repoWith({ 'app.js': '' }, { ...(shared ? { [SETTINGS]: shared } : {}), ...(local ? { '.claude/settings.local.json': local } : {}) })), saved);
    return offer.missing;
  };
  assert.deepEqual(await missing(ask('Bash(gh pr merge:*)', 'PowerShell(gh pr merge *)', 'Bash(gh release create)')), BASE.slice(2), 'a rule for the bare command only is not the same');
  assert.deepEqual(await missing(ask(BASE[0]), `\uFEFF${ask(...BASE.slice(1))}`), []);
  assert.deepEqual(await missing(undefined, ask(...BASE)), []);
  // An allow rule is no ask rule, and a file that isn't JSON has none.
  assert.deepEqual(await missing(JSON.stringify({ permissions: { allow: BASE } }), '// a comment'), BASE);
});

test('a merge with Git is asked about only for Local branches, with a remote or without one', async () => {
  const repo = repoWith();
  const offer = (way, place) => ruleOffer({ ...at(repo), ...place }, saved, { way });
  const merge = rulesFor('git merge');
  assert.deepEqual(merge, ['Bash(git merge *)', 'PowerShell(git merge *)']);
  for (const [remote, rest] of [[true, BASE], [false, BASE.slice(2)]]) {
    const local = await offer('local-branches', { remote });
    assert.deepEqual([local.missing, local.merges], [[...merge, ...rest], true]);
    for (const way of ['pull-requests', 'in-the-folder', undefined]) {
      const other = await offer(way, { remote });
      assert.deepEqual([other.missing, other.merges], [rest, remote], way);
    }
  }
});

// ------------------------------------------------------------------ the commands the user names (SA-866)

test('what was typed as commands, and their rules: the name anywhere, and the subcommand as a word of its own', () => {
  assert.deepEqual(typedCommands('  kubectl   apply ,psql,, aws s3 rm,psql , '), ['kubectl apply', 'psql', 'aws s3 rm']);
  assert.deepEqual(typedCommands('  , '), []);
  // Windows' endings go, so that both ways to type a name give one rule. Capitals stay: a rule for Bash tells them apart.
  assert.deepEqual(typedCommands('kubectl.exe apply, kubectl apply, Desk.CMD set, psql.exe, my.exe.tool, desk run.cmd'), ['kubectl apply', 'Desk set', 'psql', 'my.exe.tool', 'desk run.cmd']);
  assert.deepEqual(typedCommands('Remove-ADUser').flatMap(namedRules), ['Bash(*Remove-ADUser*)', 'PowerShell(*Remove-ADUser*)']);
  // A script by its file name: the shape that the trial caught behind node, a path and a variable.
  assert.deepEqual(namedRules('desk.mjs delete').filter((r) => r.startsWith('Bash')), ['Bash(*desk.mjs* delete *)', 'Bash(*desk.mjs* delete)']);
  assert.deepEqual(namedRules('psql'), ['Bash(*psql*)', 'PowerShell(*psql*)']);
  assert.deepEqual(namedRules('kubectl apply'), ['Bash(*kubectl* apply *)', 'PowerShell(*kubectl* apply *)', 'Bash(*kubectl* apply)', 'PowerShell(*kubectl* apply)']);
  assert.deepEqual(namedRules('aws s3 rm').slice(0, 1), ['Bash(*aws* s3 rm *)']);
  assert.deepEqual(namedRules('python -m pip install').filter((r) => r.startsWith('Bash')), ['Bash(*python* -m pip install *)', 'Bash(*python* -m pip install)']);
  // An argument with a slash or a backslash in it stays as typed. So does a Windows option, which also has rules for Bash in
  // the form that Git Bash needs, with two slashes: the last column.
  for (const [typed, words, inGitBash] of [
    ['schtasks /delete', '*schtasks* /delete', '*schtasks* //delete'],
    ['shutdown /s', '*shutdown* /s', '*shutdown* //s'],
    ['net stop spooler /y', '*net* stop spooler /y', '*net* stop spooler //y'],
    ['schtasks /delete /tn desk /f', '*schtasks* /delete /tn desk /f', '*schtasks* //delete //tn desk //f'],
    ['desk run /opt/deploy /y', '*desk* run /opt/deploy /y', '*desk* run /opt/deploy //y'],
    ['desk run /opt/deploy', '*desk* run /opt/deploy'],
    ['desk run /opt/', '*desk* run /opt/'],
    ['schtasks //delete', '*schtasks* //delete'],
    ['reg delete HKLM\\Software\\x', '*reg* delete HKLM\\Software\\x'],
    ['robocopy C:\\old\\ D:\\new', '*robocopy* C:\\old\\ D:\\new'],
    ['kubectl delete deployment/web', '*kubectl* delete deployment/web'],
    ['docker push registry.io/app', '*docker* push registry.io/app'],
  ]) {
    assert.equal(commandsProblem(typed), undefined, typed);
    const both = [`Bash(${words} *)`, `PowerShell(${words} *)`, `Bash(${words})`, `PowerShell(${words})`];
    assert.deepEqual(typedCommands(typed).flatMap(namedRules), [...both, ...(inGitBash ? [`Bash(${inGitBash} *)`, `Bash(${inGitBash})`] : [])]);
  }
});

test('what can not be a rule, or would ask about almost everything, is refused, naming it', () => {
  for (const fine of ['', ' , ', 'psql', 'kubectl apply, psql', 'npm run db:migrate', 'git push', 'desk.mjs delete', 'kubectl.exe apply', 'python3.12 -m', 'az vm delete', 'Remove-ADUser', 'terraform apply -auto-approve', 'bash -c', 'wörk set', 'python -m pip install', 'deno run', 'npm run build.js', 'kubectl apply.sh']) assert.equal(commandsProblem(fine), undefined, fine);
  for (const [typed, why] of [
    ...['(', ')', '*', '"', "'", '`', '|', '&', ';', '$', '<', '=', '@', '\u0000'].map((c) => [`psql, desk de${c}lete`, `Leave out the ${c} in desk de${c}lete.`]),
    ...['./desk', 'C:/tools/desk', 'C:\\tools\\desk', 'tools\\desk'].map((p) => [`${p} delete`, `Give ${p} without its folder, and a script without what runs it, such as desk.mjs delete.`]),
    ...['tools/desk.mjs', 'C:/tools/desk.mjs', 'tools\\desk.mjs', './desk.mjs', 'C:\\ops\\run.ps1'].map((p) => [`psql, node ${p} delete`, `Give ${p} without its folder, and a script without what runs it, such as desk.mjs delete.`]),
    // What runs a script goes, since the rule would want it right before the file's name, and agents write a path between.
    ...['node desk.mjs', 'Node.exe desk.js', 'node22 desk.cjs', 'bun desk.ts', 'python desk.py', 'python3.12 desk.PY', 'bash desk.sh', 'sh desk.sh', 'pwsh desk.ps1', 'powershell desk.ps1', 'ruby desk.rb', 'perl desk.pl']
      .map((c) => c.split(' '))
      .flatMap(([runs, script]) => ['', ' delete'].map((then) => [`psql, ${runs} ${script}${then}`, `Leave out ${runs.replace('.exe', '')} in ${runs.replace('.exe', '')} ${script}${then}, and name the script alone: ${script}${then}.`])),
    ['-n prod', "-n prod doesn't start with a command's name."],
    ['psql, del C:\\temp\\', 'Leave out C:\\temp\\ in del C:\\temp\\. A rule that ends in \\ misses the command when nothing follows it.'],
    ['reg delete HKLM\\Software\\', 'Leave out HKLM\\Software\\ in reg delete HKLM\\Software\\.'],
    ...['node', 'Python', 'bash', 'git', 'npm', 'cmd.exe', 'python3', 'python3.12', 'Python3.12.exe', 'pip3', 'node22', 'bash-5.2'].map((c) => [`kubectl apply, ${c}`, `${c.replace('.exe', '')} alone would ask about almost everything.`]),
    ['gh', 'gh alone is inside many other words'],
    ['gh.exe', 'gh alone is inside many other words'],
  ]) {
    assert.ok(commandsProblem(typed)?.startsWith(why), `${typed}: ${commandsProblem(typed)}`);
  }
});

test('the commands named in an earlier run are read back from their rules, and nothing is guessed from a rule of another form', () => {
  const typed = 'kubectl apply, psql, schtasks /delete, reg delete HKLM\\Software\\x, npm run release, wörk set, aws s3 rm';
  assert.deepEqual(namedBefore([...namedRules('psql'), ...rulesFor('npm publish'), ...typedCommands(typed).flatMap(namedRules)]), ['psql', ...typedCommands(typed).filter((c) => c !== 'psql')]);
  // Both ways to write the option, and not the second where only the first was named.
  assert.deepEqual(namedBefore(namedRules('schtasks /delete')), ['schtasks /delete']);
  assert.deepEqual(namedBefore(['schtasks /delete', 'schtasks //delete'].flatMap(namedRules)), ['schtasks /delete', 'schtasks //delete']);
  for (const rules of [
    namedRules('kubectl apply').slice(1), ['Bash(*psql*)'], ['Bash(*psql* *)', 'PowerShell(*psql* *)'], rulesFor('kubectl apply'), ['Bash', 'PowerShell'], ['Read(*psql*)', 'mcp__x'],
    // What Add Agents would refuse, or write in another form.
    ...['git', 'a|b', "x' calc", 'x"y z', '$(x) y', 'kubectl  apply', 'psql.exe', 'a,b', 'x\ny', 'del C:\\temp\\'].map(namedRules),
  ]) assert.deepEqual(namedBefore(rules), [], JSON.stringify(rules));
});

test('the rules for named commands: after the others, only what is missing, nothing else in the file changed, and a worker gets them', async () => {
  const text = '{\r\n    "model": "opus",\r\n    "permissions": {\r\n        "allow": ["Read"],\r\n        "ask": [\r\n            "Bash(*psql*)"\r\n        ]\r\n    }\r\n}\r\n';
  const repo = repoWith(undefined, { [SETTINGS]: text, '.claude/settings.local.json': JSON.stringify({ permissions: { ask: BASE } }) });
  const named = ['kubectl apply', 'psql'];
  const wanted = [...namedRules('kubectl apply'), 'PowerShell(*psql*)'];
  const offer = await ruleOffer(at(repo), saved, { named });
  assert.deepEqual([offer.missing, offer.named, offer.wanted], [wanted, named, BASE.length + 6]);
  assert.deepEqual(await addRules(offer.file, offer.missing, saved), { added: wanted });
  const after = fs.readFileSync(offer.file, 'utf8');
  assert.equal(after, text.replace('"Bash(*psql*)"', ['Bash(*psql*)', ...wanted].map((r) => JSON.stringify(r)).join(',\r\n            ')));
  assert.deepEqual((await ruleOffer(at(repo), saved, { named })).missing, []);
  // A worker in a worktree is given them, trusted or not (docs/dev/vault-ask-rules.md says that they then ask).
  const passed = carriedSettings({ shared: JSON.parse(after), trusted: false, localIsOwn: false, terminal: false, home: TEMP, worktree: [] });
  assert.deepEqual(passed.settings.permissions.ask, ['Bash(*psql*)', ...wanted]);

  // With nothing typed, those that are there count as named all the same, and every rule for a shell is told.
  const later = await ruleOffer(at(repo), saved);
  assert.deepEqual([later.missing, later.named, later.shellAsks], [[], ['psql', 'kubectl apply'], ['Bash(*psql*)', ...wanted, ...BASE]]);

  // Without Git and with nothing that publishes, they are all there is.
  const plain = path.join(TEMP, `r${++made}`);
  fs.mkdirSync(plain);
  const only = await ruleOffer({ repo: plain, git: 'none', remote: false }, saved, { way: 'in-the-folder', named: ['psql'] });
  assert.deepEqual([only.missing, only.publishes, only.merges], [namedRules('psql'), false, false]);

  // An option named with one slash and with two: the rules that both have are offered, counted and written once.
  for (const [typed, last] of [['schtasks /delete, schtasks //delete', 'PowerShell(*schtasks* //delete)'], ['schtasks //delete, schtasks /delete', 'PowerShell(*schtasks* /delete)']]) {
    const both = await ruleOffer({ repo: plain, git: 'none', remote: false }, saved, { named: typedCommands(typed) });
    assert.deepEqual([both.wanted, both.missing.length, new Set(both.missing).size, both.missing.at(-1)], [8, 8, 8, last], typed);
    assert.deepEqual(await addRules(both.file, both.missing, saved), { added: both.missing });
    assert.deepEqual(JSON.parse(fs.readFileSync(both.file, 'utf8')).permissions.ask, both.missing);
    fs.rmSync(both.file);
  }
});

// ------------------------------------------------------------------ the edit

test('the rules go in after what is there, laid out like it, and nothing else changes', () => {
  const [a, b] = RULES.map((r) => JSON.stringify(r));
  for (const [before, after] of [
    ['{}', `{\n  "permissions": {\n    "ask": [\n      ${a},\n      ${b}\n    ]\n  }\n}`],
    ['{\n}\n', `{\n  "permissions": {\n    "ask": [\n      ${a},\n      ${b}\n    ]\n  }\n}\n`],
    ['{\n\t"model": "opus"\n}\n', `{\n\t"model": "opus",\n\t"permissions": {\n\t\t"ask": [\n\t\t\t${a},\n\t\t\t${b}\n\t\t]\n\t}\n}\n`],
    ['{\n    "permissions": {\n        "allow": ["Read"]\n    },\n    "z": 1\n}', `{\n    "permissions": {\n        "allow": ["Read"],\n        "ask": [\n            ${a},\n            ${b}\n        ]\n    },\n    "z": 1\n}`],
    ['{\n  "permissions": {\n    "ask": [\n      "Read",\n\n      "Edit"\n    ],\n    "deny": []\n  }\n}\n', `{\n  "permissions": {\n    "ask": [\n      "Read",\n\n      "Edit",\n      ${a},\n      ${b}\n    ],\n    "deny": []\n  }\n}\n`],
    ['{\n  "permissions": {\n    "ask": []\n  }\n}\n', `{\n  "permissions": {\n    "ask": [\n      ${a},\n      ${b}\n    ]\n  }\n}\n`],
    ['{\n  "permissions": {\n  },\n  "z": 1\n}\n', `{\n  "permissions": {\n    "ask": [\n      ${a},\n      ${b}\n    ]\n  },\n  "z": 1\n}\n`],
    // A list, or a whole file, on one line stays on one.
    ['{\n  "permissions": {\n    "ask": ["Read"]\n  }\n}\n', `{\n  "permissions": {\n    "ask": ["Read", ${a}, ${b}]\n  }\n}\n`],
    ['{\n  "permissions": { "allow": [] }\n}\n', `{\n  "permissions": { "allow": [], "ask": [${a}, ${b}] }\n}\n`],
    ['{"model":"opus"}', `{"model":"opus","permissions":{"ask":[${a},${b}]}}`],
    ['{ "permissions": {} }\n', `{ "permissions": {"ask": [${a}, ${b}]} }\n`],
    // Brackets, quotes and keys of the same name in places that don't count.
    ['{\n  "ask": ["]"],\n  "a\\"b": "}\\\\",\n  "hooks": {"permissions": {"ask": [1]}},\n  "permi\\u0073sions": {"ask": ["Bash(x \\"]\\" *)"]}\n}', `{\n  "ask": ["]"],\n  "a\\"b": "}\\\\",\n  "hooks": {"permissions": {"ask": [1]}},\n  "permi\\u0073sions": {"ask": ["Bash(x \\"]\\" *)", ${a}, ${b}]}\n}`],
  ]) {
    for (const [as, what] of [[(t) => t, 'LF'], [(t) => t.replace(/\n/g, '\r\n'), 'CRLF'], [(t) => `\uFEFF${t}`, 'a BOM']]) {
      assert.deepEqual(withRules(as(before), RULES), { text: before.includes('\n') || what !== 'CRLF' ? as(after) : after }, `${what}: ${before}`);
    }
  }
});

test('every layout: only an insertion, what is wanted when read, and the same again with other rules', () => {
  const shapes = [{}, { a: 1 }, { permissions: {} }, { permissions: { allow: ['Read'] }, b: [{}] }, { permissions: { ask: [] } }, { permissions: { ask: ['Read'] }, c: null }, { x: { y: [1, 2] }, permissions: { deny: [], ask: ['Read', 'Edit'], z: 'ü' } }];
  let n = 0;
  for (const shape of shapes) {
    for (const indent of [0, 2, 4, '\t']) {
      for (const eol of ['\n', '\r\n']) {
        for (const bom of ['', '\uFEFF']) {
          for (const end of ['', eol]) {
            const text = bom + JSON.stringify(shape, null, indent).replace(/\n/g, eol) + end;
            const { text: next } = withRules(text, RULES);
            let i = 0;
            while (i < text.length && text[i] === next[i]) i++;
            assert.equal(next.slice(0, i) + next.slice(i + next.length - text.length), text, 'something was changed or removed');
            const want = { ...shape, permissions: { ...shape.permissions, ask: [...(shape.permissions?.ask ?? []), ...RULES] } };
            assert.deepEqual(JSON.parse(next.replace('\uFEFF', '')), want);
            if (indent) {
              if (Object.keys(shape).length) assert.equal(next, bom + JSON.stringify(want, null, indent).replace(/\n/g, eol) + end);
              assert.ok(eol === '\r\n' || !next.includes('\r'));
              assert.ok(eol === '\n' || !text.includes('\n') || !/[^\r]\n/.test(next));
            }
            assert.deepEqual(JSON.parse(withRules(next, ['Bash(x *)']).text.replace('\uFEFF', '')).permissions.ask.at(-1), 'Bash(x *)');
            n++;
          }
        }
      }
    }
  }
  assert.equal(n, 224);
});

test('a file that is not plain JSON, or has another shape, is refused, saying why', () => {
  for (const [text, why, broken] of [
    ['', /^is empty/, true],
    [' \n', /^is empty/, true],
    ['{\n  // mine\n  "a": 1\n}', /not plain JSON/, true],
    ['{"a": 1,}', /not plain JSON/, true],
    ['[]', /no JSON object/],
    ['null', /no JSON object/],
    ['{"permissions": null}', /permissions entry that is not an object/],
    ['{"permissions": []}', /permissions entry that is not an object/],
    ['{"permissions": {"ask": "Read"}}', /permissions\.ask entry that is not a list of rules/],
    ['{"permissions": {"ask": ["Read", 1]}}', /permissions\.ask entry that is not a list of rules/],
    ['{"permissions": {}, "permissions": {"ask": []}}', /has permissions in it twice/],
    ['{"permissions": {"ask": [], "ask": []}}', /has permissions\.ask in it twice/],
  ]) {
    const got = withRules(text, RULES);
    assert.match(got.why ?? '', why, text);
    assert.equal(got.broken, broken, text);
  }
});

// ------------------------------------------------------------------ the file

test('a new file, and one that is there: written whole, with no other file left, and nothing the second time', async () => {
  for (const later of [{}, { [SETTINGS]: '{\r\n  "model": "opus"\r\n}\r\n' }]) {
    const repo = repoWith(undefined, later);
    const file = path.join(repo, '.claude', 'settings.json');
    assert.deepEqual(await addRules(file, RULES, saved), { added: RULES });
    const text = fs.readFileSync(file, 'utf8');
    if (later[SETTINGS]) assert.equal(text, withRules(later[SETTINGS], RULES).text);
    else assert.equal(text, `${rulesJson(RULES)}\n`);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
    assert.deepEqual(await addRules(file, RULES, saved), { added: [] });
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('the file is read again before the write: a rule or a setting that came in meanwhile stays, and one that broke is left alone', async () => {
  const repo = repoWith(undefined, { [SETTINGS]: '{\n  "a": 1\n}\n' });
  const { file, missing } = await ruleOffer(at(repo), saved);
  fs.writeFileSync(file, `{\n  "a": 2,\n  "permissions": {\n    "ask": [\n      "${BASE[1]}"\n    ]\n  }\n}\n`);
  assert.deepEqual(await addRules(file, missing, saved), { added: [BASE[0], BASE[2], BASE[3]] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 2, permissions: { ask: [BASE[1], BASE[0], BASE[2], BASE[3]] } });
  fs.writeFileSync(file, '{ // half');
  assert.match((await addRules(file, missing, saved)).why, /not plain JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ // half');
});

test('a file that can not be changed is refused in the offer and at the write, with its bytes as they were', async () => {
  const text = '{\n  "a": 1\n}\n';
  const cases = {
    'has changes in an editor': () => undefined,
    'is not UTF-8': (file) => fs.writeFileSync(file, Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])),
    'is read-only': (file) => fs.chmodSync(file, 0o444),
    'a hard link': (file) => fs.linkSync(file, `${file}.other`),
    'is not a file': (file) => (fs.rmSync(file), fs.mkdirSync(file)),
    'is a link': (file) => (fs.rmSync(file), fs.mkdirSync(`${file}.d`), fs.symlinkSync(`${file}.d`, file, 'junction')),
  };
  for (const [why, spoil] of Object.entries(cases)) {
    if (why === 'is read-only' && process.getuid?.() === 0) continue; // root can write anything
    const file = path.join(repoWith(undefined, { [SETTINGS]: text }), '.claude', 'settings.json');
    spoil(file);
    const bytes = () => (fs.statSync(file).isFile() ? fs.readFileSync(file).toString('latin1') : 'a folder');
    const before = [bytes(), fs.readdirSync(path.dirname(file))];
    const unsaved = (f) => why === 'has changes in an editor' && f === file;
    const offer = await ruleOffer(at(path.dirname(path.dirname(file))), unsaved);
    assert.ok(offer.refused?.why.includes(why), `${why}: ${JSON.stringify(offer.refused)}`);
    assert.ok((await addRules(file, RULES, unsaved)).why?.includes(why), why);
    assert.deepEqual([bytes(), fs.readdirSync(path.dirname(file))], before, why);
    if (why === 'is read-only') fs.chmodSync(file, 0o644);
  }
});

test('a write that fails leaves the file as it was and no temporary file', async (t) => {
  const text = '{\n  "a": 1\n}\n';
  const file = path.join(repoWith(undefined, { [SETTINGS]: text }), '.claude', 'settings.json');
  const { writeFile } = fsp;
  const failing = {
    writeFile: async (f, _text, o) => (await writeFile(f, '{ "ha', o), Promise.reject(new Error('a synthetic full disk'))),
    rename: () => Promise.reject(new Error('a synthetic lock')),
  };
  for (const [name, fail] of Object.entries(failing)) {
    const mocked = t.mock.method(fsp, name, fail);
    const got = await addRules(file, RULES, saved);
    mocked.mock.restore();
    assert.match(got.why ?? '', /^could not be written: a synthetic (full disk|lock)$/, name);
    assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readdirSync(path.dirname(file))], [text, ['settings.json']], name);
  }
  // One that can't be taken away either is named.
  const mocks = [t.mock.method(fsp, 'rename', failing.rename), t.mock.method(fsp, 'rm', () => Promise.reject(new Error('stuck')))];
  const got = await addRules(file, RULES, saved);
  mocks.forEach((m) => m.mock.restore());
  assert.match(got.why, /a synthetic lock, and .+settings\.json\.sessionsai-.+\.tmp is still there: stuck$/);
});

test("the file keeps its mode", { skip: process.platform === 'win32' && 'Windows has no file mode' }, async () => {
  const file = path.join(repoWith(undefined, { [SETTINGS]: '{}' }), '.claude', 'settings.json');
  fs.chmodSync(file, 0o600);
  await addRules(file, RULES, saved);
  assert.equal(fs.statSync(file).mode & 0o7777, 0o600);
});

test('what Git does with the file: tracked, a new file, ignored and by which rule, and tracked though a rule ignores it', async () => {
  const inGit = async (repo) => (await ruleOffer(at(repo), saved)).git;
  assert.deepEqual(await inGit(repoWith({ [SETTINGS]: '{}' })), { kind: 'tracked' });
  assert.deepEqual(await inGit(repoWith()), { kind: 'untracked' });
  assert.deepEqual(await inGit(repoWith(undefined, { [SETTINGS]: '{}' })), { kind: 'untracked' });
  const ignoring = repoWith({ '.gitignore': 'x\n\n.claude/\n' });
  assert.deepEqual(await inGit(ignoring), { kind: 'ignored', rule: '.gitignore, line 3' });
  fs.mkdirSync(path.join(ignoring, '.claude'));
  fs.writeFileSync(path.join(ignoring, SETTINGS), '{}');
  git(ignoring, 'add', '-f', SETTINGS);
  assert.deepEqual(await inGit(ignoring), { kind: 'tracked' });
});
