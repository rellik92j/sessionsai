const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('fs/promises');
const { copilotTerminalAgentsDir, copilotTerminalHome, copilotUserAgentsDir, lacksServer, listCopilotAgents, namesCopilotTools, parseCopilotAgent } = require('../out/copilotAgents');
const { isCopilotAgent, copilotAgentRule, unsafeCopilotAgent } = require('../out/copilotChat');

const GOOD = '---\ndescription: d\n---\nSay ok.\n';

/** A temp folder with a home, the user's agents folder and `write(<path under it>, text)`; removed after `body`. */
async function withFolders(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-agents-'));
  const write = (file, text = GOOD) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const list = async (folder) => {
    const agents = await listCopilotAgents(folder && path.join(root, folder), path.join(root, 'user', 'agents'), path.join(root, 'home'));
    return agents.map((a) => `${a.name} ${path.relative(root, a.filePath).split(path.sep).join('/')}`);
  };
  try {
    await body({ root, write, list });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('parseCopilotAgent agrees with what Copilot CLI said of each recorded file', () => {
  const { copilotCli, files } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-agents', 'shapes.json'), 'utf8'));
  assert.match(copilotCli, /^\d+\.\d+\.\d+/);
  assert.ok(files.length > 200);
  for (const f of files) {
    const read = parseCopilotAgent(f.text);
    // `unread`: rare YAML this reader leaves out, though Copilot CLI loads it.
    assert.equal(read ? (read.hidden ? 'hidden' : 'loads') : 'refused', f.unread ? 'refused' : f.result, `${f.name}: ${JSON.stringify(f.text)}`);
  }
});

test('parseCopilotAgent: the name and description it gives', () => {
  const of = (front) => parseCopilotAgent(`---\n${front}\n---\n`);
  assert.deepEqual(of('name: Docs Writer\ndescription: Writes docs. # not this'), { name: 'Docs Writer', description: 'Writes docs.', hidden: false });
  assert.deepEqual(of('description: >-\n  Use when: a\n  and b\nuser-invocable: false'), { name: undefined, description: 'Use when: a and b', hidden: true });
  assert.equal(of('description: "a: \\"b\\"\\nc"').description, 'a: "b" c');
  assert.equal(of("description: 'it''s'").description, "it's");
  assert.equal(of('description: ""').description, undefined);
  assert.ok(of('constructor: a\ntoString: b\n__proto__: c\ndescription: d'), 'no key means anything it should not');
});

test('the tools an agent names: whether any is an MCP tool as Copilot CLI writes it, and whether it is given a server (SA-881)', () => {
  const of = (tools) => parseCopilotAgent(`---\ndescription: d\n${tools}\n---\n`);
  assert.equal(of('x: y').tools, undefined);
  for (const [tools, names, forCopilot, lacks] of [
    ['tools: Read, mcp__vault__*, shell', ['Read', 'mcp__vault__*', 'shell'], false, true],
    ['tools: Read, vault/*', ['Read', 'vault/*'], true, false],
    ['tools: [read, "vault/get_item"]', ['read', 'vault/get_item'], true, false],
    ['tools:\n  - read\n  - other/get-it', ['read', 'other/get-it'], true, true],
    // A path in a Claude Code rule is no tool's name.
    ['tools: Bash(npm run a/b *), Read(src/*)', ['Bash(npm run a/b *)', 'Read(src/*)'], false, true],
    ['tools: "*"', ['*'], false, false],
    ['tools: []', [], false, true],
  ]) {
    assert.deepEqual(of(tools).tools, names, tools);
    assert.deepEqual([namesCopilotTools(of(tools)), lacksServer(of(tools), 'vault')], [forCopilot, lacks], tools);
  }
  assert.deepEqual([namesCopilotTools(of('x: y')), lacksServer(of('x: y'), 'vault')], [false, false], 'without the field, every tool');
});

test('parseCopilotAgent never throws, and a very long line does not hold it up', () => {
  for (let i = 0; i < 500; i++) {
    const junk = Array.from({ length: 60 }, () => '-:"\'|>#\n \t[]{}ab,&'[Math.floor(Math.random() * 20)]).join('');
    parseCopilotAgent(`---\n${junk}\n---\n`);
    parseCopilotAgent(`---\ndescription: d\n${junk}\n---\n`);
  }
  const started = Date.now();
  const long = 200_000;
  for (const line of [`a${' '.repeat(long)}b`, `description: a${' '.repeat(long)}b`, `description: a${' #'.repeat(long)}`, `description: [${'['.repeat(long)}`, `description: "${'\\'.repeat(long)}`, `${'a '.repeat(long)}`]) {
    try {
      parseCopilotAgent(`---\n${line}\n---\n`);
    } catch (err) {
      // The regular expression engine's own stack limit, which listCopilotAgents catches.
      assert.ok(err instanceof RangeError, String(err));
    }
  }
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
});

/** `depth` maps or lists in each other, as the field `x`: with the frontmatter itself, one level more. */
const NESTED = {
  'lists in brackets': (depth) => `x: ${'['.repeat(depth)}${']'.repeat(depth)}`,
  'lists in brackets, with text': (depth) => `x: ${'[a, '.repeat(depth)}${']'.repeat(depth)}`,
  'maps in braces': (depth) => `x: ${'{a: '.repeat(depth)}b${'}'.repeat(depth)}`,
  maps: (depth) => `x:\n${Array.from({ length: depth }, (_, i) => `${' '.repeat(i + 1)}a:\n`).join('')}${' '.repeat(depth + 1)}b`,
  lists: (depth) => `x:\n${Array.from({ length: depth }, (_, i) => `${' '.repeat(i + 1)}-\n`).join('')}${' '.repeat(depth + 1)}b`,
  'maps in lists': (depth) => `x:\n${Array.from({ length: depth / 2 }, (_, i) => `${'  '.repeat(i + 1)}- a:\n`).join('')}${'  '.repeat(depth / 2 + 1)} b`,
};

test('parseCopilotAgent: maps and lists more than 20 deep, closed or not, are refused rather than gone into', () => {
  const read = (front) => parseCopilotAgent(`---\ndescription: d\n${front}\n---\n`);
  for (const [what, of] of Object.entries(NESTED)) {
    assert.ok(read(of(18)), `${what}, 18 deep`);
    // Without the limit these load. 40 KB of the first took seconds, and 200 KB all the memory there was.
    for (const depth of [20, 100]) {
      assert.equal(read(of(depth)), undefined, `${what}, ${depth} deep`);
    }
  }
  assert.ok(read(NESTED.maps(19)));
  assert.ok(read(NESTED['lists in brackets'](19)));
  assert.ok(read(`hooks:\n  PreToolUse:\n    - matcher: a\n      hooks:\n        - type: command\n          command: b`), 'as deep as real files go');
});

test('parseCopilotAgent: more than 64 KB of frontmatter is refused; the text below it does not count', () => {
  const of = (length) => {
    const front = 'description: d\nx: ';
    // Each line's end counts too.
    return `---\n${front}${'a'.repeat(length - front.length - 1)}\n---\n${'body\n'.repeat(50_000)}`;
  };
  assert.ok(parseCopilotAgent(of(64 * 1024)));
  assert.equal(parseCopilotAgent(of(64 * 1024 + 1)), undefined);
  assert.equal(parseCopilotAgent(`---\ndescription: d\n${'# note\n'.repeat(10_000)}---\n`), undefined, 'comments count');
});

test('parseCopilotAgent: quotes in a nested list are read as before', () => {
  const read = (value) => !!parseCopilotAgent(`---\ndescription: d\nx: ${value}\n---\n`);
  for (const good of [`[ 'a, ]' , "b\\", [" ]`, `['a', 'b',]`, `[ it's, b"c ]`, `[['a', 'b'], "c"]`, `['']`, '[]']) {
    assert.ok(read(good), good);
  }
  for (const bad of [`['a]`, `[a, , b]`, `['a' b]`, `[[a}]`, '[a: b: c, ]]']) {
    assert.ok(!read(bad), bad);
  }
});

test('parseCopilotAgent: a map in braces is read as one on lines is, and refused when an entry is no `key: value` or comes twice', () => {
  const read = (front) => !!parseCopilotAgent(`---\ndescription: d\n${front}\n---\n`);
  const server = '{type: local, command: x, args: [], tools: ["*"]}';
  for (const good of ['x: {}', 'x: {a: 1}', 'x: {a: , b: [c, {d: e}],}', 'x: {"a, b": "c: d}", \'e\': \'it\'\'s, f\'}', 'x: {"a":"b, c"}', 'x: [{a: "]"}, ["}"]]', `mcp-servers: {a: ${server}}`]) {
    assert.ok(read(good), good);
  }
  for (const bad of ['{a: 1, a: 2}', '{a: 1, "a": 2}', '[{b: {a: 1, a: 2}}]', '{a: "b" c}', '{a: [b] c}', '{a: b: c}', '{a: b[c]}', '{a: 1, , b: 2}', '{a: 1, b}', '{a}', '{: a: b}', '{a: [1}]', '{a: "b}']) {
    assert.ok(!read(`x: ${bad}`), bad);
  }
  for (const bad of ['{a: 1}', '{a: }', '{a: [x]}', `{a: ${server}, b: 1}`, `{a: ${server}, a: ${server}}`, '{a: {type: local, command: x}}']) {
    assert.ok(!read(`mcp-servers: ${bad}`), bad);
    assert.ok(!read(`mcp-servers:\n  ${bad}`), `${bad}, on the next line`);
  }
});

test('listCopilotAgents: a file with a broken map in braces, or a server Copilot CLI refuses, does not hide a good one with its id', () =>
  withFolders(async ({ root, write, list }) => {
    fs.mkdirSync(path.join(root, 'home/repo/.git'), { recursive: true });
    const [gh, cl] = ['home/repo/.github/agents', 'home/repo/.claude/agents'];
    for (const [id, front] of [['servers', 'mcp-servers: {a: 1}'], ['twice', 'x: {a: 1, a: 2}'], ['broken', 'x: {a: "b" c}'], ['timeout', 'mcp-servers: {a: {command: x, args: [], tools: [], timeout: 0}}'], ['fine', 'x: {a: "b, #c"}']]) {
      write(`${gh}/${id}.md`, `---\ndescription: d\n${front}\n---\n`);
      write(`${cl}/${id}.md`);
    }
    assert.deepEqual((await list('home/repo')).sort(), [`broken ${cl}/broken.md`, `fine ${gh}/fine.md`, `servers ${cl}/servers.md`, `timeout ${cl}/timeout.md`, `twice ${cl}/twice.md`]);
  }));

test('listCopilotAgents: a file nested too deep is left out, and the ones beside it are listed', () =>
  withFolders(async ({ root, write, list }) => {
    fs.mkdirSync(path.join(root, 'home/repo/.git'), { recursive: true });
    const dir = 'home/repo/.github/agents';
    write(`${dir}/a.md`);
    write(`${dir}/b.md`, `---\ndescription: d\n${NESTED['lists in brackets'](30)}\n---\n`);
    write(`${dir}/c.md`, `---\ndescription: d\n${NESTED.maps(30)}\n---\n`);
    write(`${dir}/d.md`);
    assert.deepEqual(await list('home/repo'), [`a ${dir}/a.md`, `d ${dir}/d.md`]);
  }));

test('listCopilotAgents looks at 1000 files and folders at most, over all agents folders, and keeps what it found', async (t) => {
  await withFolders(async ({ root, write, list }) => {
    fs.mkdirSync(path.join(root, 'home/repo/.git'), { recursive: true });
    const dir = 'home/repo/.github/agents';
    write('user/agents/mine.md');
    write(`${dir}/a.md`);
    write(`${dir}/y.md`);
    write(`${dir}/z/in.md`);
    write('home/repo/.claude/agents/role.md');
    // Names that are gone when they are looked at, as they count too: a thousand real files take many seconds to write.
    let gone = 0;
    const real = fsp.readdir;
    t.mock.method(fsp, 'readdir', async (folder, ...rest) => {
      const names = await real(folder, ...rest);
      return folder === path.join(root, dir) ? [...names, ...Array.from({ length: gone }, (_, i) => `gone${i}.md`)] : names;
    });
    const [mine, a, y, sub, role] = ['mine user/agents/mine.md', `a ${dir}/a.md`, `y ${dir}/y.md`, `z--in ${dir}/z/in.md`, 'role home/repo/.claude/agents/role.md'];
    // mine, a, y, the folder z, in and role are six names.
    gone = 994;
    assert.deepEqual(await list('home/repo'), [mine, a, y, sub, role]);
    gone = 995;
    assert.deepEqual(await list('home/repo'), [mine, a, y, sub]);
  });
});

test('listCopilotAgents reads 8 MB at most, and nothing after the file that would go over it', () =>
  withFolders(async ({ root, write, list }) => {
    fs.mkdirSync(path.join(root, 'home/repo/.git'), { recursive: true });
    const dir = 'home/repo/.github/agents';
    const full = GOOD + 'x'.repeat(1024 * 1024 - GOOD.length);
    for (let i = 0; i < 9; i++) {
      write(`${dir}/f${i}.md`, full);
    }
    write('home/repo/.claude/agents/f8.md');
    write('home/repo/.claude/agents/role.md');
    // The small f8 further down is not what Copilot CLI would start as f8, so it is not listed either.
    assert.deepEqual(await list('home/repo'), Array.from({ length: 8 }, (_, i) => `f${i} ${dir}/f${i}.md`));
  }));

test('listCopilotAgents: personal first, then .github/agents and .claude/agents, each nearest first, up to the repository', () =>
  withFolders(async ({ root, write, list }) => {
    fs.mkdirSync(path.join(root, 'home/work/repo/.git'), { recursive: true });
    write('user/agents/mine.md');
    write('user/agents/both.md');
    write('home/work/.github/agents/above.md');
    write('home/work/repo/.github/agents/both.md');
    write('home/work/repo/.github/agents/top.md');
    write('home/work/repo/.claude/agents/top.md');
    write('home/work/repo/.claude/agents/role.md');
    write('home/work/repo/.claude/agents/near.md');
    write('home/work/repo/pkg/.claude/agents/near.md');
    write('home/work/repo/pkg/.claude/agents/top.md');
    fs.mkdirSync(path.join(root, 'home/work/repo/pkg/src'));
    const repo = 'home/work/repo';
    const personal = ['both user/agents/both.md', 'mine user/agents/mine.md'];
    const top = `top ${repo}/.github/agents/top.md`;
    assert.deepEqual(await list(repo), [...personal, top, `near ${repo}/.claude/agents/near.md`, `role ${repo}/.claude/agents/role.md`]);
    // A .github/agents further up still comes before a nearer .claude/agents.
    assert.deepEqual(await list(`${repo}/pkg/src`), [...personal, top, `near ${repo}/pkg/.claude/agents/near.md`, `role ${repo}/.claude/agents/role.md`]);
    // A worktree has a .git file, and ends at itself.
    write('home/work/repo/tree/.git', 'gitdir: elsewhere\n');
    assert.deepEqual(await list(`${repo}/tree`), personal);
    assert.deepEqual(await list(undefined), personal);
    const [mine] = (await listCopilotAgents(undefined, path.join(root, 'user/agents'), path.join(root, 'home'))).slice(1);
    assert.deepEqual(mine, { name: 'mine', description: 'd', scope: 'user', filePath: path.join(root, 'user/agents/mine.md'), folder: 'personal' });
  }));

test("listCopilotAgents: outside a repository it stops at the home folder, whose .claude/agents are Claude Code's own", () =>
  withFolders(async ({ write, list }) => {
    write('.github/agents/above-home.md');
    write('home/.github/agents/at-home.md');
    write('home/.claude/agents/claude-user.md');
    write('home/loose/.github/agents/loose.md');
    write('home/loose/folder/.claude/agents/near.md');
    const atHome = 'at-home home/.github/agents/at-home.md';
    assert.deepEqual(await list('home/loose/folder'), ['loose home/loose/.github/agents/loose.md', atHome, 'near home/loose/folder/.claude/agents/near.md']);
    assert.deepEqual(await list('home'), [atHome]);
    // Not under home: up to the root.
    write('other/deep/.github/agents/here.md');
    assert.deepEqual((await list('other/deep')).slice(0, 2), ['here other/deep/.github/agents/here.md', 'above-home .github/agents/above-home.md']);
  }));

test('listCopilotAgents: the id is the file name, subfolders joined with --; which of two files in one folder wins', () =>
  withFolders(async ({ root, write, list }) => {
    fs.mkdirSync(path.join(root, 'home/repo/.git'), { recursive: true });
    const dir = 'home/repo/.github/agents';
    write(`${dir}/x.md`);
    write(`${dir}/x.agent.md`);
    write(`${dir}/sub/nested.md`);
    write(`${dir}/sub/flat.md`);
    write(`${dir}/sub--flat.md`);
    write(`${dir}/z.agent.agent.md`);
    write(`${dir}/with space.md`);
    for (const skipped of ['UPPER.MD', 'notes.txt', '.dot.md', '.dot/in.md', '.md', '.agent.md', 'm.mdx']) {
      write(`${dir}/${skipped}`);
    }
    assert.deepEqual((await list('home/repo')).sort(), [
      `sub--flat ${dir}/sub--flat.md`,
      `sub--nested ${dir}/sub/nested.md`,
      `with space ${dir}/with space.md`,
      `x ${dir}/x.agent.md`,
      `z.agent ${dir}/z.agent.agent.md`,
    ]);
  }));

test('listCopilotAgents: hidden agents are marked and still win; a file that does not load, or cannot be read, hides nothing', () =>
  withFolders(async ({ root, write }) => {
    fs.mkdirSync(path.join(root, 'home/repo/.git'), { recursive: true });
    write('home/repo/.github/agents/quiet.md', '---\nname: Quiet One\ndescription: d\nuser-invocable: false\n---\n');
    write('home/repo/.claude/agents/quiet.md');
    write('home/repo/.github/agents/broken.md', '---\ndescription: Use when: x\n---\n');
    write('home/repo/.claude/agents/broken.md');
    write('home/repo/.github/agents/big.md', `${GOOD}${'x'.repeat(1024 * 1024)}`);
    write('home/repo/.github/agents/latin.md', Buffer.concat([Buffer.from('---\ndescription: caf'), Buffer.from([0xe9]), Buffer.from('\n---\n')]));
    fs.mkdirSync(path.join(root, 'home/repo/.github/agents/folder.md'));
    // The user's agents folder is a file here.
    write('user/agents', 'not a folder');
    const agents = await listCopilotAgents(path.join(root, 'home/repo'), path.join(root, 'user/agents'), path.join(root, 'home'));
    assert.deepEqual(agents.map((a) => [a.name, a.folder, a.hidden, a.displayName]), [
      ['quiet', '.github/agents', true, 'Quiet One'],
      ['broken', '.claude/agents', undefined, undefined],
    ]);
  }));

test('listCopilotAgents follows linked folders, once each, and a link back to its own folder ends there', () =>
  withFolders(async ({ root, write, list }) => {
    fs.mkdirSync(path.join(root, 'home/repo/.git'), { recursive: true });
    const dir = 'home/repo/.github/agents';
    write(`${dir}/plain.md`);
    write('shared/in.md');
    const links = [
      ['shared', `${dir}/one`],
      ['shared', `${dir}/two`],
      [dir, `${dir}/loop`],
      ['nowhere', `${dir}/dangling`],
      ['shared', 'home/repo/.claude/agents'],
    ];
    fs.mkdirSync(path.join(root, 'home/repo/.claude'));
    for (const [target, link] of links) {
      // A junction on Windows, which needs no special rights; an ordinary symbolic link elsewhere.
      fs.symlinkSync(path.join(root, target), path.join(root, link), 'junction');
    }
    assert.deepEqual(await list('home/repo'), [`plain ${dir}/plain.md`, `one--in ${dir}/one/in.md`, 'in home/repo/.claude/agents/in.md']);
  }));

test('copilotUserAgentsDir: agents under COPILOT_HOME, else ~/.copilot/agents', () => {
  const home = path.join('C:', 'Users', 'me');
  assert.equal(copilotUserAgentsDir({}, home), path.join(home, '.copilot', 'agents'));
  assert.equal(copilotUserAgentsDir({ COPILOT_HOME: '' }, home), path.join(home, '.copilot', 'agents'));
  assert.equal(copilotUserAgentsDir({ COPILOT_HOME: path.join('D:', 'copilot') }, home), path.join('D:', 'copilot', 'agents'));
});

test("copilotTerminalAgentsDir: the terminal's COPILOT_HOME, and none when it can't be told", () => {
  const root = path.resolve('/');
  const home = path.join(root, 'home');
  const [own, set] = [path.join(root, 'own'), path.join(root, 'set')];
  const of = (settings) => copilotTerminalAgentsDir(settings, { COPILOT_HOME: own }, home);
  assert.equal(of({}), path.join(own, 'agents'));
  assert.equal(of({ env: { COPILOT_HOME: set } }), path.join(set, 'agents'));
  assert.equal(of({ env: { COPILOT_HOME: '${env:COPILOT_HOME}/sub' } }), path.join(own, 'sub', 'agents'));
  for (const none of [null, '', '${env:SA_676_NOT_SET}']) {
    assert.equal(of({ env: { COPILOT_HOME: none } }), path.join(home, '.copilot', 'agents'), String(none));
  }
  // The folder of a relative path is wherever Copilot CLI starts.
  for (const unknown of ['${userHome}/copilot', 'copilot', '~/copilot', '%USERPROFILE%\\copilot']) {
    assert.equal(of({ env: { COPILOT_HOME: unknown } }), undefined, unknown);
  }
});

test("copilotTerminalHome: the terminal's home folder, by the variable of the system, and null when it can't be told (SA-676)", () => {
  const root = path.resolve('/');
  const [own, set] = [path.join(root, 'own'), path.join(root, 'set')];
  for (const [platform, name, other] of [['win32', 'USERPROFILE', 'HOME'], ['linux', 'HOME', 'USERPROFILE'], ['darwin', 'HOME', 'USERPROFILE']]) {
    const env = { [name]: own, [other]: set };
    const of = (settings) => copilotTerminalHome(settings, env, own, platform);
    const personal = (settings) => copilotTerminalAgentsDir(settings, env, own, platform);
    for (const same of [{}, { env: { [other]: set } }, { env: { [name]: `\${env:${name}}` } }]) {
      assert.equal(of(same), own, platform);
      assert.equal(personal(same), path.join(own, '.copilot', 'agents'), platform);
    }
    for (const changed of [{ env: { [name]: set } }, { env: { [name]: `\${env:${other}}` } }, { defaultProfile: 'x', profiles: { x: { env: { [name]: path.join(own, '..', 'set') } } } }]) {
      assert.equal(of(changed), set, platform);
      assert.equal(personal(changed), path.join(set, '.copilot', 'agents'), platform);
    }
    for (const value of [null, '', 'rel', '~', '${userHome}', '${workspaceFolder}/x']) {
      const unknown = { env: { [name]: value } };
      assert.equal(of(unknown), null, `${platform}, ${value}`);
      assert.equal(personal(unknown), undefined, `${platform}, ${value}`);
      // COPILOT_HOME does not need it.
      assert.equal(personal({ env: { ...unknown.env, COPILOT_HOME: set } }), path.join(set, 'agents'), `${platform}, ${value}`);
    }
    assert.equal(copilotTerminalHome({ env: { [name]: null } }, {}, own, platform), own, 'the extension has none either');
  }
});

test('listCopilotAgents: with the home folder not known, parents count in a repository only (SA-676)', () =>
  withFolders(async ({ root, write }) => {
    for (const dir of ['home/repo/.git', 'home/repo/pkg', 'home/loose/folder']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    for (const dir of ['home/repo', 'home/repo/pkg', 'home/loose', 'home/loose/folder']) {
      write(`${dir}/.github/agents/gh-${path.basename(dir)}.md`);
      write(`${dir}/.claude/agents/cl-${path.basename(dir)}.md`);
    }
    const names = async (folder, home) => (await listCopilotAgents(path.join(root, folder), undefined, home)).map((a) => a.name);
    assert.deepEqual(await names('home/repo/pkg', null), ['gh-pkg', 'gh-repo', 'cl-pkg', 'cl-repo']);
    assert.deepEqual(await names('home/loose/folder', null), ['gh-folder', 'cl-folder']);
    assert.deepEqual(await names('home/loose/folder', path.join(root, 'home', 'loose')), ['gh-folder', 'gh-loose', 'cl-folder'], 'up to the home it is given');
  }));

test('listCopilotAgents without a user folder lists the project\'s agents', () =>
  withFolders(async ({ root, write }) => {
    fs.mkdirSync(path.join(root, 'home/repo/.git'), { recursive: true });
    write('home/repo/.github/agents/a.md');
    write('home/.copilot/agents/mine.md');
    assert.deepEqual((await listCopilotAgents(path.join(root, 'home/repo'), undefined, path.join(root, 'home'))).map((a) => a.name), ['a']);
  }));

test('isCopilotAgent: only names no shell acts on, and one word for a script of the user\'s own', () => {
  for (const name of ['reviewer', 'sub--nested', 'a b', 'plugin:agent', '_x', 'z.agent', '7up', 'révision', '文書', 'x'.repeat(100)]) {
    assert.ok(isCopilotAgent(name, true), name);
    assert.ok(isCopilotAgent(name, false), name);
    assert.equal(isCopilotAgent(name, true, true), !name.includes(' '), name);
  }
  // PowerShell, cmd and POSIX shells between them act on these; Git Bash rewrites what looks like a path.
  for (const ch of '"\'`$%!&|<>^;,=()[]{}*?~#@+/\\\n\r\t\0\u201c\u2019') {
    assert.ok(!isCopilotAgent(`a${ch}b`, true), JSON.stringify(ch));
    assert.ok(!isCopilotAgent(`a${ch}b`, false), JSON.stringify(ch));
  }
  // Letters Windows can turn into a quote, a backtick, `!`, `^` or `|`.
  for (const ch of '\u02ba\u030e\u02cb\u0300\u01c3\u02c6\u01c0') {
    assert.ok(!isCopilotAgent(`a${ch}b`, false), ch.codePointAt(0).toString(16));
  }
  assert.ok(!isCopilotAgent('u\u0308ber', true));
  assert.ok(isCopilotAgent('u\u0308ber', false), 'a decomposed letter, as macOS may store it');
  for (const bad of ['', ' a', '-a', '.a', ':a', 'x'.repeat(101), undefined, 5]) {
    assert.ok(!isCopilotAgent(bad), String(bad));
  }
  assert.equal(copilotAgentRule('x'.repeat(101)), "An agent's name is at most 100 characters.");
  assert.match(copilotAgentRule('a b', true), /can't have a space here/);
  assert.match(copilotAgentRule('a&b', true), /may only have letters, digits, spaces/);
  assert.match(unsafeCopilotAgent('a&b'), /^The agent "a&b" is not put on a command line/);
});
