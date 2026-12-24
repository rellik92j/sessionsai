// The model picker in Copilot CLI Chat here tabs (SA-334): the list `copilot help config` gives, the id check, the
// --model a turn passes, a model Copilot CLI refuses, and the model a session was last set to.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const { CopilotChat, copilotChatArgs, copilotMessageNeedsFile, copilotSessionName, INLINE_MESSAGE_MAX, SESSION_NAME_PREFIX, copilotTerminalArgs, isCopilotModel, refusesModel, unsafeCopilotModel, unsafeHandoffFolder, unsafeShellPath } = require('../out/copilotChat');
const { CopilotModelCatalog, parseCopilotModels } = require('../out/copilotModels');
const { parseCopilotSession } = require('../out/copilotCliParser');
const { autoOnlyHolds } = require('../out/sessionParser');
const { chatStateMessage } = require('../out/chatView');
const { handBlockShim, npmNodeShim, pnpmNodeShim, psFileShim, quotingShims } = require('./helpers/cmdShims');

const fixtures = path.join(__dirname, 'fixtures');
const read = (...p) => fs.readFileSync(path.join(fixtures, ...p), 'utf8');
const lines = (...p) => read(...p).split('\n').filter((l) => l.trim());
const ID = 'c0c0c0c0-0000-4000-8000-000000000001';

// ---------- the list ----------

test('the models under `model` in copilot help config, in order, without repeats or ids a shell could act on', () => {
  assert.deepEqual(parseCopilotModels(read('copilot-models', 'help-config.txt')), [
    'claude-example-5.5',
    'gpt-example-6.2-sol',
    'mai-example-2-flash',
    'gemini-example-4',
  ]);
  // Windows line ends read the same.
  assert.deepEqual(parseCopilotModels(read('copilot-models', 'help-config.txt').replace(/\n/g, '\r\n')).length, 4);
});

test('text it cannot read gives an empty list, never an error', () => {
  for (const text of ['', 'garbage', '`model`:', '  `model`: AI model\n\n    - "gpt-x"', '  `model`: AI model\n    - gpt-unquoted', '  `models`: x\n    - "gpt-x"', undefined, null, 42]) {
    assert.deepEqual(parseCopilotModels(text), [], JSON.stringify(text));
  }
  // The list ends at the first line that is not one of its entries.
  assert.deepEqual(parseCopilotModels('  `model`: x\n    - "a-1"\n    other text\n    - "b-2"\n'), ['a-1']);
});

test('the list is read once per copilot, says loading until then, and failed when the read fails or lists nothing', async () => {
  const reads = [];
  const done = [];
  const answers = { good: read('copilot-models', 'help-config.txt'), empty: 'Configuration Settings:\n', bad: null };
  const catalog = new CopilotModelCatalog(
    (key) => {
      reads.push(key);
      if (key === 'throws') throw new Error('spawn EINVAL');
      return answers[key] === null ? Promise.reject(new Error('exited with code 1')) : Promise.resolve(answers[key]);
    },
    (key) => done.push(key),
  );
  assert.deepEqual(catalog.get('good'), { state: 'loading', models: [] });
  assert.equal(catalog.get('good').state, 'loading');
  await catalog.settled('good');
  await new Promise((r) => setImmediate(r));
  assert.equal(catalog.get('good').state, 'ready');
  assert.equal(catalog.get('good').models.length, 4);
  for (const key of ['empty', 'bad', 'throws']) {
    catalog.get(key);
    await catalog.settled(key);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(catalog.get(key), { state: 'failed', models: [] }, key);
  }
  assert.deepEqual(reads, ['good', 'empty', 'bad', 'throws'], 'each copilot is read once');
  assert.deepEqual(done, ['good', 'empty', 'bad', 'throws']);
});

test('a failed read is kept for 60 s, then read again once; a read that works is kept for good', async () => {
  let clock = 1_000_000;
  const reads = [];
  const done = [];
  // Fails twice (a timeout, then a text with no list), then works.
  const answers = [() => Promise.reject(new Error('timed out')), () => Promise.resolve('Configuration Settings:\n'), () => Promise.resolve(read('copilot-models', 'help-config.txt'))];
  const catalog = new CopilotModelCatalog(
    (key) => {
      reads.push(clock);
      return answers[reads.length - 1]();
    },
    (key) => done.push(key),
    () => undefined,
    () => clock,
  );
  const settle = async () => {
    await catalog.settled('k');
    await new Promise((r) => setImmediate(r));
  };
  catalog.get('k');
  await settle();
  assert.deepEqual(catalog.get('k'), { state: 'failed', models: [] });
  assert.equal(reads.length, 1);

  // The failure is kept: no read before 60 s.
  for (const later of [0, 1, 30_000, 59_999]) {
    clock = 1_000_000 + later;
    assert.equal(catalog.get('k').state, 'failed');
  }
  await settle();
  assert.equal(reads.length, 1, 'no retry before 60 s');

  // At 60 s the next request reads again, once, and keeps showing the fallback while it runs.
  clock = 1_060_000;
  assert.deepEqual(catalog.get('k'), { state: 'failed', models: [] });
  assert.deepEqual(catalog.get('k'), { state: 'failed', models: [] });
  assert.equal(reads.length, 2, 'one retry, not one per request');
  await settle();
  assert.equal(catalog.get('k').state, 'failed', 'the retry found no list either');
  assert.deepEqual(done, ['k', 'k']);

  // That failure starts its own 60 s.
  clock = 1_119_999;
  catalog.get('k');
  assert.equal(reads.length, 2);
  clock = 1_120_000;
  catalog.get('k');
  assert.equal(reads.length, 3);
  await settle();
  assert.equal(catalog.get('k').state, 'ready');
  assert.equal(catalog.get('k').models.length, 4);

  // A read that worked is never read again.
  clock += 10 * 60_000;
  catalog.get('k');
  await settle();
  assert.equal(reads.length, 3, 'a success stops the retries');
  assert.deepEqual(reads, [1_000_000, 1_060_000, 1_120_000]);
});

// ---------- the id and the command line ----------

test('a model id goes on the command line only when it has letters, digits, ".", "_" and "-"', () => {
  for (const id of ['auto', 'gpt-6.2-sol', 'claude-sonnet-5.5', 'mai_code-2', 'K3', 'a'.repeat(100)]) {
    assert.ok(isCopilotModel(id), id);
  }
  for (const id of ['', '-x', '.x', 'a b', 'a&calc', 'a|b', 'a"b', '%PATH%', 'a^b', 'a<b', 'a;b', 'a[1m]', 'a:b', 'a/b', 'é', 'a\nb', 'a'.repeat(101), undefined, null, 3]) {
    assert.ok(!isCopilotModel(id), JSON.stringify(id));
  }
  assert.match(unsafeCopilotModel('a&calc'), /^The model "a&calc" has characters a shell could act on/);
});

test('--model=<id> goes last, and only when a model is given; Default passes none', () => {
  const base = [`--resume=${ID}`, '--output-format', 'json', '--stream', 'on'];
  assert.deepEqual(copilotChatArgs(ID, 'read'), base);
  assert.deepEqual(copilotChatArgs(ID, 'read', undefined), base);
  assert.deepEqual(copilotChatArgs(ID, 'read', ''), base);
  assert.deepEqual(copilotChatArgs(ID, 'read', 'auto'), [...base, '--model=auto']);
  assert.deepEqual(copilotChatArgs(ID, 'all', 'gpt-6.2-sol'), [...base, '--allow-all-tools', '--model=gpt-6.2-sol']);
  assert.deepEqual(copilotChatArgs(ID, 'read', 'x&calc'), base, 'an unsafe id is never added');
});

test('Continue in terminal passes the picked model as --model <id>; Default and an unsafe id pass none', () => {
  assert.deepEqual(copilotTerminalArgs(ID, 'gpt-6.2-sol'), ['--resume', ID, '--model', 'gpt-6.2-sol']);
  assert.deepEqual(copilotTerminalArgs(ID, 'auto'), ['--resume', ID, '--model', 'auto']);
  assert.deepEqual(copilotTerminalArgs(ID), ['--resume', ID]);
  assert.deepEqual(copilotTerminalArgs(ID, ''), ['--resume', ID], 'Default');
  for (const unsafe of ['x&calc', 'a b', '"x"', '%PATH%', 'a^b', '-x', 'a'.repeat(101)]) {
    assert.deepEqual(copilotTerminalArgs(ID, unsafe), ['--resume', ID], JSON.stringify(unsafe));
  }
});

test('a handoff folder is typed into a shell only when no character in its path is one a shell acts on (SA-366)', () => {
  const ok = [
    ['C:\\Users\\alex\\AppData\\Local\\Temp\\claude-sessions-handoffs', true],
    ['C:\\Users\\José Ñúñez\\AppData\\Local\\Temp\\claude-sessions-handoffs', true],
    ['C:\\Users\\a.b-c_d (Work)\\AppData\\Local\\Temp\\[1]+@#~\'x', true],
    ['C:\\Users\\Владимир\\AppData\\Local\\Temp\\データ', true],
    ['/var/folders/xy/abc123_def/T/claude-sessions-handoffs', false],
    ['/tmp/claude-sessions-handoffs', false],
    ['/home/a.b-c/tmp dir/claude-sessions-handoffs', false],
  ];
  for (const [p, windows] of ok) {
    assert.equal(unsafeShellPath(p, windows), undefined, p);
  }
  // The decomposed form of an accented letter (e + U+0301) is a letter and a mark, so it is accepted as it is.
  assert.equal(unsafeShellPath('C:\\Users\\Jose\u0301\\Temp', true), undefined);
  const bad = ['$', '%', '!', '`', '"', '&', '|', '^', '<', '>', ';', ',', '=', '*', '?', '{', '}', '\r', '\n', '\t', '\0', '\u201C', '\u2019', '\u02BA', '\u0300', '\u01C3', '\u01C0', '\u02C6', '\u030E', '\u02CB', '\u0302', '\u200D'];
  for (const ch of bad) {
    for (const windows of [true, false]) {
      assert.equal(unsafeShellPath(`C:\\Users\\a${ch}b\\Temp`.replace(/\\/g, windows ? '\\' : '/'), windows), ch, `${JSON.stringify(ch)} windows=${windows}`);
    }
  }
  // Only the modifier letters that best-fit to a shell character are refused: the ʻokina U+02BB in a Hawaiian name, and
  // the rest of the family, pass.
  assert.equal(unsafeShellPath('C:\\Users\\Ka\u02BBiulani\\AppData\\Local\\Temp\\claude-sessions-handoffs', true), undefined);
  for (const cp of [0x02b9, 0x02bb, 0x02bc, 0x02bd, 0x02be, 0x02bf, 0x02c1, 0x02c7, 0x02c8, 0x02ca, 0x02cf]) {
    assert.equal(unsafeShellPath(`/home/a${String.fromCodePoint(cp)}b`, false), undefined, `U+${cp.toString(16)}`);
  }
  // Marks and letters only OEM code pages best-fit to `"`, `^`, `,` or a tab: refused on Windows, kept elsewhere, so a
  // decomposed ü (u + U+0308) in a macOS path still passes.
  for (const ch of ['\u0306', '\u0308', '\u030C', '\u0327', '\u20DD', '\u3007']) {
    assert.equal(unsafeShellPath(`C:\\Users\\u${ch}b\\Temp`, true), ch, `U+${ch.codePointAt(0).toString(16)} windows`);
    assert.equal(unsafeShellPath(`/Users/u${ch}b/tmp`, false), undefined, `U+${ch.codePointAt(0).toString(16)} posix`);
  }
  // The first offending character is the one named.
  assert.equal(unsafeShellPath('C:\\Users\\a%b$c\\Temp', true), '%');
  // A backslash separates folders on Windows; in POSIX double quotes it can escape the next character.
  assert.equal(unsafeShellPath('C:\\Temp\\x', true), undefined);
  assert.equal(unsafeShellPath('/tmp/a\\b', false), '\\');

  assert.match(unsafeHandoffFolder('C:\\Users\\a$b\\Temp\\claude-sessions-handoffs', '$'), /^The temporary folder C:\\Users\\a\$b\\Temp\\claude-sessions-handoffs has "\$", which a shell could act on, so nothing is typed into a terminal and Copilot CLI is not started\. .*TEMP and TMP.*TMPDIR/);
  assert.match(unsafeHandoffFolder('/tmp/a\nb', '\n'), / has U\+000A, which /, 'a character that cannot be shown is named by its code point');
});

test('a short Copilot CLI message is typed inline only when every character is on the allowlist (SA-369)', () => {
  const inline = [
    'next please',
    'Fix the parser, then run the tests; ok?',
    "it's done (mostly) - see a.ts [line 3] @alex #12 a+b=c ~ok_x: yes.",
    'Überprüfe café naïve',
    'Владимир データ 中文 ١٢٣',
    'Jose\u0301',
    'Ka\u02BBiulani',
    'x'.repeat(INLINE_MESSAGE_MAX),
  ];
  for (const m of inline) {
    assert.equal(copilotMessageNeedsFile(m, false), false, m);
    assert.equal(copilotMessageNeedsFile(m, true), false, `${m} on Windows`);
  }
  const viaFile = [
    'hi!', '!!', 'echo !$', 'a!b',
    // Git Bash rewrites an argument that looks like a POSIX path, so a `/` anywhere goes through the file.
    "it's done (mostly) - see src/a.ts [line 3] @alex #12 a+b=c ~ok_x: yes.", '/review the diff', 'a=/b', '/compact',
    'C:\\temp', 'ends with \\', 'a\\\\b',
    'say \u201Cnext\u201D', '\u201Enext\u201C', 'it\u2019s',
    'fix&calc', 'a|b', 'a<b', 'a>b', 'a^b',
    'say "next"', 'cost $5', '%PATH%', 'a`b', 'line\nbreak', 'cr\rhere', 'tab\there', 'a*b', 'a{b}', 'nul\0',
    // Best-fit lookalikes, both the ANSI and the OEM sets, on every platform.
    'a\u02BAb', 'a\u01C3b', 'a\u0300b', 'a\u02C6b', 'u\u0308b', 'a\u3007b', 'a\u20DDb',
    // Emoji and joiners are not letters, so they go through the file too.
    'ship it \u{1F680}', 'a\u200Db',
    'x'.repeat(INLINE_MESSAGE_MAX + 1),
  ];
  for (const m of viaFile) {
    assert.equal(copilotMessageNeedsFile(m, false), true, JSON.stringify(m));
    assert.equal(copilotMessageNeedsFile(m, true), true, `${JSON.stringify(m)} on Windows`);
  }
});

test('on Windows a one-word Copilot CLI message with a character a .cmd script acts on outside quotes goes in a file (SA-541)', () => {
  for (const ch of ['(', ')', ',', ';', '=']) {
    for (const m of [`fix${ch}me`, ch, `${ch}x`, `x${ch}`]) {
      assert.equal(copilotMessageNeedsFile(m, true), true, m);
      assert.equal(copilotMessageNeedsFile(m, false), false, `${m} off Windows`);
      // With a space it is in quotes, in a script that passes %* on as it is.
      assert.equal(copilotMessageNeedsFile(`${m} now`, true), false, `${m} now`);
    }
  }
  assert.equal(copilotMessageNeedsFile('x)else,calc', true), true);
  assert.equal(copilotMessageNeedsFile("it's.a:one-word_[message]@#+~?", true), false);
  assert.equal(copilotMessageNeedsFile('fix,me'), process.platform === 'win32', 'the platform is the one it runs on');
});

test('Continue in Copilot CLI names the session with only characters no shell acts on', () => {
  assert.equal(copilotSessionName('Create Chat Session'), 'Continued: Create Chat Session', 'a plain title is unchanged');
  // & is literal inside double quotes, but on Windows a .cmd script in a folder with a space can lose them (SA-541).
  assert.equal(copilotSessionName('Fix #12 & more', false), 'Continued: Fix #12 & more');
  assert.equal(copilotSessionName('Fix #12 & more', true), 'Continued: Fix #12 more');
  assert.equal(copilotSessionName('a&&b&', true), 'Continued: a b');
  assert.equal(copilotSessionName('&', true), 'Continued');
  assert.equal(copilotSessionName('a & b'), process.platform === 'win32' ? 'Continued: a b' : 'Continued: a & b', 'the platform is the one it runs on');
  // The rest stays: the name always has a space, so a script that passes %* on as it is gets it in quotes.
  assert.equal(copilotSessionName('x)else,(y);z=1', true), 'Continued: x)else,(y);z=1');
  assert.equal(copilotSessionName('a $(calc) b'), 'Continued: a (calc) b');
  assert.equal(copilotSessionName('50% `x`'), 'Continued: 50 x');
  assert.equal(copilotSessionName('%PATH%!x'), 'Continued: PATH x');
  assert.equal(copilotSessionName('"quoted" | <in> ^ \\path'), 'Continued: quoted in path');
  assert.equal(copilotSessionName('“curly” ‘single’ – em — dash'), "Continued: 'curly' 'single' - em - dash");
  assert.equal(copilotSessionName('first line\nsecond\r\nthird'), 'Continued: first line second third');
  assert.equal(copilotSessionName('Café 日本語 naïve'), 'Continued: Café 日本語 naïve', 'letters in any script are kept');
  assert.equal(copilotSessionName('$`%!'), 'Continued', 'nothing safe left: a bare Continued');
  assert.equal(copilotSessionName(''), 'Continued');
  // `/` is kept only because the name starts with plain words: Git Bash rewrites "/x" or "a=/b" as a path, but not
  // "Continued: /x". A change to the prefix must revisit that (see copilotSessionName).
  assert.equal(SESSION_NAME_PREFIX, 'Continued: ');
  assert.equal(copilotSessionName('/review src/a.ts a=/b'), 'Continued: /review src/a.ts a=/b');
  for (const title of ['/x', 'a=/b', '-a/b', '=/b', 'x', '\u{1F680} /x']) {
    assert.ok(copilotSessionName(title).startsWith('Continued: '), JSON.stringify(title));
  }
  const risky = ['$(rm -rf ~)', '`whoami`', '%COMSPEC%', '!!', 'a\\b', 'say "hi"', 'x\r\ny', '${HOME}', '„x“', 'a ^& b', 'tab\there', '🚀 launch'];
  for (const title of risky) {
    assert.doesNotMatch(copilotSessionName(title), /[$`%!^|<>"\\\r\n\t“”„‟]/, JSON.stringify(title));
  }
});

/** Git Bash, or undefined where Git for Windows is not in its usual folder. */
const GIT_BASH = [process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
  .map((dir) => dir && path.join(dir, 'Git', 'bin', 'bash.exe'))
  .find((file) => file && fs.existsSync(file));

/**
 * Runs lines in a real shell as if typed there, where `stub541.cmd` is each of `shims` in turn, in a folder called
 * `folder`: a stand-in, so nothing here is or starts Copilot CLI. `use` gets a function that gives what a line printed,
 * and the arguments the script passed on (undefined when it never started).
 */
function withTypedLines(folder, shims, start, use) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-typed-'));
  try {
    const got = path.join(root, 'got.json');
    const stub = path.join(root, 'stub.js');
    fs.writeFileSync(stub, `require('fs').writeFileSync(${JSON.stringify(got)}, JSON.stringify(process.argv.slice(2)));`);
    for (const [name, text] of Object.entries(shims(stub))) {
      const dir = path.join(root, name, folder);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'stub541.cmd'), text);
      const env = { ...process.env, PATH: `${dir};${path.dirname(process.execPath)};${process.env.PATH}` };
      use(name, (args) => {
        fs.rmSync(got, { force: true });
        const [exe, ...before] = start(`stub541.cmd ${args}`);
        const run = spawnSync(exe, before, { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
        assert.equal(run.error, undefined);
        return { out: run.stdout, args: fs.existsSync(got) ? JSON.parse(fs.readFileSync(got, 'utf8')) : undefined };
      });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
const inPowerShell = (line) => ['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference = 'SilentlyContinue'; ${line}`, 'utf16le').toString('base64')];
const inGitBash = (line) => [GIT_BASH, '--noprofile', '--norc', '-c', line];

test('typed into PowerShell, no Copilot CLI message runs a command in a script with an IF block (SA-541)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const shims = (stub) => ({ pnpm: pnpmNodeShim('..\\..\\stub.js'), hand: handBlockShim(process.execPath, stub) });
  withTypedLines('bin', shims, inPowerShell, (name, typed) => {
    // Unchecked, this one word runs echo: it is what the check is for.
    const odd = 'x)else,echo,HIT';
    assert.match(typed(`--resume id -i "${odd}"`).out, /^HIT/m, name);
    assert.ok(copilotMessageNeedsFile(odd, true));
    // What is typed instead, and the same characters in a message that goes on the line.
    const inFile = 'My next message is in C:\\T\\message-1.md. Read it and do what it asks.';
    assert.deepEqual(typed(`--resume id --add-dir "C:\\T" -i "${inFile}"`), { out: '', args: ['--resume', 'id', '--add-dir', 'C:\\T', '-i', inFile] }, name);
    const spaced = 'so ) else echo HIT, (or; not) a=b?';
    assert.equal(copilotMessageNeedsFile(spaced, true), false);
    assert.deepEqual(typed(`--resume id -i "${spaced}"`), { out: '', args: ['--resume', 'id', '-i', spaced] }, name);
  });
});

test('typed into Git Bash, no title or message runs a command in a script in a folder with a space (SA-541)', { skip: !(process.platform === 'win32' && GIT_BASH) && 'Windows with Git Bash only' }, () => {
  const shims = () => ({ npm: npmNodeShim('..\\..\\stub.js'), pnpm: pnpmNodeShim('..\\..\\stub.js') });
  withTypedLines('a b', shims, inGitBash, (name, typed) => {
    const asTitle = (sessionName) => typed(`--add-dir "C:\\T" --name "${sessionName}" -i "Read the handoff in C:\\T\\h.md: it is there."`);
    // With the & left in, echo runs. Without it nothing does; the script does not start there, whatever the text.
    const title = 'a & echo HIT x';
    assert.match(asTitle(copilotSessionName(title, false)).out, /^HIT/m, name);
    const nothing = { out: '', args: undefined };
    assert.deepEqual(asTitle(copilotSessionName(title, true)), nothing, name);
    for (const text of ['x ) else echo HIT', 'x , echo HIT', 'x ; echo HIT', 'x = echo HIT', ') else, echo; HIT = (y']) {
      assert.equal(copilotMessageNeedsFile(text, true), false, text);
      assert.deepEqual(typed(`--resume id -i "${text}"`), nothing, `${name}, message: ${text}`);
      assert.deepEqual(asTitle(copilotSessionName(text, true)), nothing, `${name}, title: ${text}`);
    }
    // The one line that starts a script there has no text in quotes, so a word goes to it as it is.
    assert.deepEqual(typed('--resume id -i "next"'), { out: '', args: ['--resume', 'id', '-i', 'next'] }, name);
  });
});

test('for a script that may add quotes of its own, a Copilot CLI message or name goes on the line only as one word (SA-565)', () => {
  for (const m of ['a NEQ b echo HIT', 'x ) else echo HIT', 'x (echo) y', 'x ; echo HIT', 'Go on, please.', 'go on']) {
    assert.equal(copilotMessageNeedsFile(m, true, true), true, m);
  }
  assert.equal(copilotMessageNeedsFile('next', true, true), false);
  assert.equal(copilotMessageNeedsFile('a)b', true, true), true);
  assert.equal(copilotSessionName('Fix the login', true, true), 'Continued-Fix-the-login');
  assert.equal(copilotSessionName('x ) else echo HIT (', true, true), 'Continued-x-else-echo-HIT');
  assert.equal(copilotSessionName('/x a=/b', true, true), 'Continued-x-a-b', 'nothing Git Bash reads as a path');
  assert.equal(copilotSessionName('&', true, true), 'Continued');
  assert.ok(Array.from(copilotSessionName('\u{20000} '.repeat(200), true, true)).length <= 120);
});

test('typed into PowerShell, no Copilot CLI message or title runs a command in a script that adds quotes of its own (SA-565)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const runs = { loop: 'a NEQ b echo HIT', set: 'x ) else echo HIT', eof: 'a NEQ b echo HIT', ps: 'x ; echo HIT', psFile: 'x ; echo HIT' };
  const shims = (stub) => ({ ...quotingShims(process.execPath, stub), psFile: psFileShim(path.join(path.dirname(stub), 'none.ps1')) });
  withTypedLines('bin', shims, inPowerShell, (name, typed) => {
    const asTitle = (sessionName) => typed(`--add-dir "C:\\T" --name "${sessionName}" -i "Read the handoff in C:\\T\\h.md: it is there."`).out;
    // Unchecked it runs echo; checked, it goes in a file, and the same text as a title is one word.
    assert.match(typed(`--resume id -i "${runs[name]}"`).out, /^HIT/m, name);
    assert.ok(copilotMessageNeedsFile(runs[name], true, true));
    assert.doesNotMatch(asTitle(copilotSessionName(`${runs[name]} (`, true, true)), /^HIT/m, name);
    if (name === 'psFile') {
      // PowerShell also runs what is in a bracket, in a message and in a title.
      assert.match(typed('--resume id -i "x (Write-Host HIT) y"').out, /^HIT/m);
      assert.ok(copilotMessageNeedsFile('x (Write-Host HIT) y', true, true));
      for (const title of ['x ; cmd /c echo HIT', 'x (Write-Host HIT)']) {
        assert.match(asTitle(copilotSessionName(title, true)), /^HIT/m, title);
      }
      assert.doesNotMatch(asTitle(copilotSessionName('x (Write-Host HIT)', true, true)), /^HIT/m);
    }
  });
});

test('Continue in Copilot CLI: letters that best-fit to shell characters on an ANSI code page become spaces', () => {
  // Each of these turns into " ` ! ^ | or ' when Windows converts Unicode argv to an ANSI code page.
  const lookalikes = [0x02ba, 0x030e, 0x02cb, 0x0300, 0x01c3, 0x02c6, 0x0302, 0x01c0, 0x02b9, 0x02bc];
  for (const cp of lookalikes) {
    const ch = String.fromCodePoint(cp);
    assert.equal(copilotSessionName(`X${ch}Y`), 'Continued: X Y', `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
  }
  // The rest of the modifier-letter quote, accent and bar family goes too.
  for (let cp = 0x02b9; cp <= 0x02bf; cp++) {
    assert.equal(copilotSessionName(`X${String.fromCodePoint(cp)}Y`), 'Continued: X Y', `U+${cp.toString(16)}`);
  }
  for (let cp = 0x02c2; cp <= 0x02cf; cp++) {
    assert.equal(copilotSessionName(`X${String.fromCodePoint(cp)}Y`), 'Continued: X Y', `U+${cp.toString(16)}`);
  }
  // A decomposed accent is composed first, so the letter survives; other marks are kept.
  assert.equal(copilotSessionName('Café à la carte'), 'Continued: Café à la carte');
  assert.equal(copilotSessionName('हिन्दी'), 'Continued: हिन्दी', 'marks a script needs are kept');
  // A stray diaeresis U+0308 best-fits to `"` on OEM code pages 437 and 862, so it goes; one that composes stays.
  assert.equal(copilotSessionName('7̈Y'), 'Continued: 7 Y');
  assert.equal(copilotSessionName('naïve über'), 'Continued: naïve über');
});

test('Continue in Copilot CLI: variation selectors and zero-width joiners leave nothing behind', () => {
  assert.equal(copilotSessionName('Ship it \u2764\uFE0F now'), 'Continued: Ship it now');
  assert.equal(copilotSessionName('Team \u{1F468}\u200D\u{1F4BB} work'), 'Continued: Team work');
  assert.equal(copilotSessionName('a\uFE0Fb\u200Dc'), 'Continued: abc');
  assert.doesNotMatch(copilotSessionName('x \u263A\uFE0E\u200D y'), /[\uFE00-\uFE0F\u200D]/);
});

test('Continue in Copilot CLI: the name is capped at 120 characters, at a word boundary', () => {
  const { SESSION_NAME_MAX } = require('../out/copilotChat');
  assert.equal(SESSION_NAME_MAX, 120);
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const name = copilotSessionName(words);
  assert.ok(name.length <= 120, `${name.length} characters`);
  assert.ok(name.length > 100, 'cut near the limit, not far before it');
  assert.ok(words.startsWith(name.slice('Continued: '.length)), 'a prefix of the title');
  assert.match(name, /word\d+$/, 'ends on a whole word');
  assert.ok(words.split(' ').includes(name.split(' ').pop()), 'the last word is not cut in half');
  // One word longer than the limit is cut where it is.
  const long = copilotSessionName('x'.repeat(500));
  assert.equal(long, `Continued: ${'x'.repeat(120 - 'Continued: '.length)}`);
  // A title that fits is unchanged, and the cap counts code points, so a non-BMP letter is never split.
  assert.equal(copilotSessionName('short title'), 'Continued: short title');
  const wide = copilotSessionName('\u{20000}'.repeat(200));
  assert.equal(Array.from(wide).length, 120);
  assert.doesNotMatch(wide, /[\uD800-\uDBFF]$/);
  // A long rename on the real path: shell syntax is gone and the cap still holds.
  const hostile = copilotSessionName('$(calc) `x` %PATH% '.repeat(200));
  assert.ok(Array.from(hostile).length <= 120);
  assert.doesNotMatch(hostile, /[$`%]/);
});

test('Continue in Copilot CLI: a long word cut at the cap never parts a letter from its combining marks', () => {
  const prefix = 'Continued: ';
  const fill = 'x'.repeat(120 - prefix.length - 1);
  // The base letter is the 120th character and its mark (U+0323, no precomposed form with q) the 121st: the letter
  // goes with its mark rather than being kept bare.
  assert.equal(copilotSessionName(`${fill}q\u0323zzz`), `${prefix}${fill}`);
  // Several marks on one letter, the first of them inside the cap.
  assert.equal(copilotSessionName(`${fill.slice(1)}q\u0323\u0307zzz`), `${prefix}${fill.slice(1)}`);
  // A Devanagari consonant with its vowel sign (a spacing mark) is not split either.
  assert.equal(copilotSessionName(`${fill}\u0915\u093F\u0915`), `${prefix}${fill}`);
  // A letter whose marks all fit is kept whole.
  assert.equal(copilotSessionName(`${fill.slice(2)}q\u0323zzzz`), `${prefix}${fill.slice(2)}q\u0323z`);
  for (const name of [`${fill}q\u0323zzz`, `${fill}\u0915\u093F\u0915`, 'q\u0323'.repeat(200)]) {
    const out = copilotSessionName(name);
    assert.ok(Array.from(out).length <= 120);
    const rest = name.slice(out.length - prefix.length);
    assert.doesNotMatch(rest, /^\p{M}/u, `cut before a mark: ${JSON.stringify(rest.slice(0, 3))}`);
  }
});

test('a refusal names the model passed and says it is not available', () => {
  assert.ok(refusesModel('Model "gpt-example-9" is not available.', 'gpt-example-9'));
  assert.ok(refusesModel('model GPT-Example-9 is unavailable for your plan', 'gpt-example-9'));
  assert.ok(!refusesModel('Model "gpt-example-8" is not available.', 'gpt-example-9'), 'another model');
  assert.ok(!refusesModel('gpt-example-9: rate limited', 'gpt-example-9'), 'another error');
  assert.ok(!refusesModel('', 'gpt-example-9'));
});

test('a refusal names the model as a whole id: one that only starts with it is another model', () => {
  for (const [short, long] of [
    ['claude-sonnet-4', 'claude-sonnet-4.5'],
    ['gpt-5', 'gpt-5-mini'],
    ['gpt-5.1', 'gpt-5.1-codex'],
  ]) {
    const message = `Execution failed: Model "${long}" is not available.`;
    assert.ok(refusesModel(message, long), long);
    assert.ok(!refusesModel(message, short), `${short} is not ${long}`);
    // Unquoted, and with the sentence's full stop right after the id.
    assert.ok(refusesModel(`Model ${short} is not available.`, short), short);
    assert.ok(refusesModel(`Not available: ${short}.`, short), `${short} then a full stop`);
    assert.ok(!refusesModel(`Model ${long} is not available.`, short), `${short} is not ${long}, unquoted`);
    assert.ok(!refusesModel(`Not available: ${long}.`, short), `${short} is not ${long}, then a full stop`);
  }
  // A longer id never matches a shorter one it starts with, and nothing matches an empty id.
  assert.ok(!refusesModel('Model "gpt-5" is not available.', 'gpt-5-mini'));
  assert.ok(!refusesModel('Model "x-gpt-5" is not available.', 'gpt-5'), 'a longer id that ends with it');
  assert.ok(!refusesModel('Model "gpt-5" is not available.', ''));
  // Characters a regular expression gives meaning to are taken as written.
  assert.ok(!refusesModel('Model "gpt-5x1" is not available.', 'gpt-5.1'));
});

test('a refusal in coloured text still names the model', () => {
  // Colour and other CSI sequences around (or before) the id are taken out before the match.
  assert.ok(refusesModel('Error: \x1b[31mgpt-5\x1b[0m is not available', 'gpt-5'));
  assert.ok(refusesModel('\x1b[1;31mModel "gpt-5" is not available.\x1b[0m', 'gpt-5'));
  assert.ok(refusesModel('Error: \x1b[31mgpt-5\x1b[0m\x1b[2K is not available', 'gpt-5'));
  assert.ok(!refusesModel('Error: \x1b[31mgpt-5-mini\x1b[0m is not available', 'gpt-5'), 'a longer id, coloured');
});

test('a refusal phrase that quotes one model refuses that model only, not another the text names', () => {
  const message = 'Execution failed: Model "y-example" is not available. Try gpt-5.';
  assert.ok(refusesModel(message, 'y-example'));
  assert.ok(refusesModel(message, 'Y-Example'), 'case-insensitive');
  assert.ok(!refusesModel(message, 'gpt-5'), 'only suggested, not refused');
  // Without that phrase the whole-id search over the text still applies.
  assert.ok(refusesModel('gpt-5 is unavailable for your plan', 'gpt-5'));
});

// ---------- the chat, against a fake child process ----------

function makeChat(overrides = {}) {
  const spawns = [];
  const unsent = [];
  const refused = [];
  let changes = 0;
  const spawn = (exe, args, cwd, shell) => {
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: (s) => (child.stdinText = s), end: () => undefined });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.end(null, 'SIGTERM'));
    child.say = (...ls) => child.stdout.emit('data', Buffer.from(ls.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'));
    child.end = (code, signal) => {
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    };
    spawns.push({ exe, args, cwd, shell, child });
    return child;
  };
  const chat = new CopilotChat({
    sessionId: ID,
    mode: 'read',
    launch: () => ({ exe: 'C:\\npm\\copilot.cmd', cwd: 'C:\\work\\demo', shell: true }),
    spawn,
    onChange: () => changes++,
    onUnsent: (t) => unsent.push(...t),
    onModelRefused: (r, now) => refused.push([r, now]),
    log: () => undefined,
    ...overrides,
  });
  return { chat, spawns, unsent, refused, changes: () => changes };
}
const modelArg = (spawn) => spawn.args.find((a) => a.startsWith('--model='));
const ok = (child, id = 'u-1') => {
  child.say({ type: 'user.message', data: { content: 'x' }, id });
  child.end(0, null);
};

test('the model the chat starts on is passed, and a change applies from the next turn only', () => {
  const { chat, spawns } = makeChat({ model: 'gpt-6.2-sol' });
  chat.send('first');
  chat.send('second');
  assert.equal(modelArg(spawns[0]), '--model=gpt-6.2-sol');
  assert.equal(chat.status.model, 'gpt-6.2-sol');
  chat.setModel('auto');
  assert.equal(spawns.length, 1, 'the running turn carries on');
  ok(spawns[0].child);
  assert.equal(modelArg(spawns[1]), '--model=auto');
  // Default ('' or none) passes no --model, also while a chat runs.
  chat.setModel('');
  assert.equal(chat.model, undefined);
  chat.send('third');
  ok(spawns[1].child);
  assert.equal(modelArg(spawns[2]), undefined);
});

test('the model Copilot CLI answered with is reported for the tooltip, Auto\'s choice included', () => {
  const { chat, spawns } = makeChat({ model: 'auto' });
  chat.send('hi');
  spawns[0].child.say(
    { type: 'user.message', data: { content: 'hi' }, id: 'u-1' },
    { type: 'session.auto_mode_resolved', data: { chosenModel: 'mai-example-2-flash' }, id: 'a-1' },
  );
  assert.equal(chat.status.modelId, 'mai-example-2-flash');
  spawns[0].child.say({ type: 'assistant.message', data: { messageId: 'm', model: 'mai-example-3', content: 'Hi.', toolRequests: [] }, id: 'm-1' });
  assert.equal(chat.status.modelId, 'mai-example-3');
  assert.equal(chatStateMessage(chat.status, chat.mode, 0, false, 'auto').modelId, 'mai-example-3');
});

test('an id that cannot go on a command line is refused: nothing starts, the message goes back, and the tab says why', () => {
  const { chat, spawns, unsent } = makeChat({ model: 'gpt&calc' });
  chat.send('hello');
  assert.equal(spawns.length, 0);
  assert.deepEqual(unsent, ['hello']);
  const note = chat.live.pieces.find((p) => p.kind === 'notice');
  assert.equal(note.tone, 'error');
  assert.match(note.text, /^The model "gpt&calc" has characters a shell could act on/);
  assert.ok(!chat.status.busy && !chat.active);
});

test('a model Copilot CLI refuses: the error shows, the message goes back, and the next turn runs on the last good model', () => {
  const { chat, spawns, unsent, refused } = makeChat({ model: 'gpt-example-6.2-sol' });
  chat.send('works');
  ok(spawns[0].child);
  chat.setModel('gpt-example-9');
  chat.send('refused one');
  chat.send('waiting');
  assert.equal(modelArg(spawns[1]), '--model=gpt-example-9');
  spawns[1].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  spawns[1].child.end(1, null);
  assert.deepEqual(unsent, ['refused one', 'waiting'], 'never taken, so both go back to the box');
  assert.deepEqual(refused, [['gpt-example-9', 'gpt-example-6.2-sol']]);
  assert.equal(chat.model, 'gpt-example-6.2-sol');
  const notes = chat.live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text);
  assert.ok(notes.some((t) => /Model "gpt-example-9" is not available\./.test(t)), notes.join('\n'));
  assert.ok(notes.some((t) => /^Copilot CLI refused the model gpt-example-9 on this account, so the model picker is on gpt-example-6\.2-sol again\. Your message is back in the box\./.test(t)), notes.join('\n'));
  assert.ok(chat.status.lastTurn.error);
  // The session is still usable: the next message runs on the last good model.
  chat.send('refused one');
  assert.equal(spawns.length, 3);
  assert.equal(modelArg(spawns[2]), '--model=gpt-example-6.2-sol');
  ok(spawns[2].child, 'u-3');
  assert.ok(!chat.status.lastTurn.error);
});

test('a model that went through earlier and is refused now is not the one the chat goes back to', () => {
  // gpt-example-9 answered a turn, then the account lost it: back to the session's model before the turn, not to it.
  const { chat, spawns, refused } = makeChat({ model: 'gpt-example-9' });
  chat.send('works');
  ok(spawns[0].child);
  chat.send('refused now');
  assert.equal(modelArg(spawns[1]), '--model=gpt-example-9');
  spawns[1].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  spawns[1].child.end(1, null);
  assert.deepEqual(refused, [['gpt-example-9', 'auto']]);
  assert.equal(chat.model, 'auto');
  assert.match(chat.live.pieces.filter((p) => p.kind === 'notice').at(-1).text, /model picker is on auto again\./);
  chat.send('again');
  assert.equal(modelArg(spawns[2]), '--model=auto');

  // With no session model to go back to either: Default, not the refused model.
  const b = makeChat({ model: 'gpt-example-9' });
  b.chat.send('works');
  ok(b.spawns[0].child);
  b.chat.send('refused now');
  b.spawns[1].child.say(...lines('copilot-stream', 'model-refused.jsonl').map((l) => l.replace('"selectedModel":"auto",', '')));
  b.spawns[1].child.end(1, null);
  assert.deepEqual(b.refused, [['gpt-example-9', undefined]]);
  assert.equal(b.chat.model, undefined);
});

test('a refused model whose id starts with the last good one: the chat goes back to the last good one', () => {
  const refusal = (model) => ({ type: 'session.error', data: { errorType: 'query', message: `Execution failed: Model "${model}" is not available.` }, id: 'e' });
  for (const [short, long] of [
    ['claude-sonnet-4', 'claude-sonnet-4.5'],
    ['gpt-5', 'gpt-5-mini'],
    ['gpt-5.1', 'gpt-5.1-codex'],
  ]) {
    const { chat, spawns, refused } = makeChat({ model: short });
    chat.send('works');
    ok(spawns[0].child);
    chat.setModel(long);
    chat.send('refused one');
    assert.equal(modelArg(spawns[1]), `--model=${long}`);
    spawns[1].child.say({ type: 'session.resume', data: { selectedModel: short, context: { cwd: 'C:\\work\\demo' } }, id: 'r' }, refusal(long));
    spawns[1].child.end(1, null);
    assert.deepEqual(refused, [[long, short]], long);
    assert.equal(chat.model, short, long);
    chat.send('again');
    assert.equal(modelArg(spawns[2]), `--model=${short}`, long);

    // With no --model passed and the session set to the shorter id, a refusal of the longer one is not the session's.
    const b = makeChat();
    b.chat.send('x');
    b.spawns[0].child.say({ type: 'session.resume', data: { selectedModel: short, context: { cwd: 'C:\\work\\demo' } }, id: 'r' }, refusal(long));
    b.spawns[0].child.end(1, null);
    assert.deepEqual(b.refused, [], long);
  }
});

test('refused with no turn that went through: back to the model the session was on; a pick made meanwhile is kept; other failures change nothing', () => {
  // Copilot CLI keeps a refused --model as the session's (SA-357), so Default would be refused too: the chat goes back to
  // the model session.resume said the session was on before this turn.
  const a = makeChat({ model: 'gpt-example-9' });
  a.chat.send('x');
  a.spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  a.spawns[0].child.end(1, null);
  assert.deepEqual(a.refused, [['gpt-example-9', 'auto']]);
  assert.equal(a.chat.model, 'auto');
  assert.match(a.chat.live.pieces.filter((p) => p.kind === 'notice').at(-1).text, /model picker is on auto again\. Your message is back in the box\./);
  a.chat.send('x');
  assert.equal(modelArg(a.spawns[1]), '--model=auto');

  // A session.resume that says nothing of the model (an older CLI): Default, and the tab says it may be refused again.
  const a2 = makeChat({ model: 'gpt-example-9' });
  a2.chat.send('x');
  a2.spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl').map((l) => l.replace('"selectedModel":"auto",', '')));
  a2.spawns[0].child.end(1, null);
  assert.deepEqual(a2.refused, [['gpt-example-9', undefined]]);
  assert.equal(a2.chat.model, undefined);
  assert.match(a2.chat.live.pieces.filter((p) => p.kind === 'notice').at(-1).text, /model picker is on Default again\. If Copilot CLI refuses the next message too, pick another model\./);

  // The chat's last good turn ran on Default: back to the session's earlier model, not to Default.
  const g = makeChat();
  g.chat.send('works');
  ok(g.spawns[0].child);
  g.chat.setModel('gpt-example-9');
  g.chat.send('x');
  g.spawns[1].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  g.spawns[1].child.end(1, null);
  assert.deepEqual(g.refused, [['gpt-example-9', 'auto']]);
  assert.equal(g.chat.model, 'auto');

  // Another model picked while the refused turn ran stays picked.
  const b = makeChat({ model: 'gpt-example-9' });
  b.chat.send('x');
  b.chat.setModel('auto');
  b.spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  b.spawns[0].child.end(1, null);
  assert.deepEqual(b.refused, [['gpt-example-9', 'auto']]);
  assert.equal(b.chat.model, 'auto');

  // A refusal printed as plain text counts too.
  const c = makeChat({ model: 'gpt-example-9' });
  c.chat.send('x');
  c.spawns[0].child.say('Error: Model "gpt-example-9" is not available.');
  c.spawns[0].child.end(1, null);
  assert.equal(c.refused.length, 1);

  // A failure that is no refusal of the model passed keeps the model.
  const d = makeChat({ model: 'gpt-example-9' });
  d.chat.send('x');
  d.spawns[0].child.say({ type: 'session.error', data: { message: 'Model "gpt-other" is not available.' }, id: 'e' }, "Error: No session, task, or name matched 'x'.");
  d.spawns[0].child.end(1, null);
  assert.deepEqual(d.refused, []);
  assert.equal(d.chat.model, 'gpt-example-9');

  // With no --model passed, an error about another model than the session's is no refusal.
  const e = makeChat();
  e.chat.send('x');
  e.spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  e.spawns[0].child.end(1, null);
  assert.deepEqual(e.refused, []);

  // With no --model passed, a refusal of the model the session is set to (left there by an earlier refused turn): the
  // chat has no model to go back to, so it stays on Default and asks for another pick.
  const f = makeChat();
  f.chat.send('x');
  f.spawns[0].child.say(
    { type: 'session.resume', data: { selectedModel: 'gpt-example-9', context: { cwd: 'C:\\work\\demo' } }, id: 'r' },
    { type: 'session.error', data: { errorType: 'query', message: 'Execution failed: Model "gpt-example-9" is not available.' }, id: 'e' },
  );
  f.spawns[0].child.end(1, null);
  assert.deepEqual(f.refused, [['gpt-example-9', undefined]]);
  assert.equal(f.chat.model, undefined);
  assert.match(
    f.chat.live.pieces.filter((p) => p.kind === 'notice').at(-1).text,
    /^Copilot CLI refused the model gpt-example-9, which this session is set to, on this account\. Pick another model \(Auto, say\) for the next message\. Your message is back in the box\./,
  );
});

// The model-refused.jsonl stream for a --model=auto turn that Copilot CLI refuses, on a session it had left on
// gpt-example-9 (a refused --model stays the session's, SA-357): the resume says gpt-example-9, the error names auto.
const autoRefusedStream = () =>
  lines('copilot-stream', 'model-refused.jsonl').map((l) => l.replace(/gpt-example-9/g, '\0').replace(/"auto"/g, '"gpt-example-9"').replace(/\0/g, 'auto'));
const lastNotice = (chat) => chat.live.pieces.filter((p) => p.kind === 'notice').at(-1).text;
const knownRefusedNotice =
  /^Copilot CLI refused the model auto on this account, and it refused gpt-example-9 earlier too, so the model picker is on Default\. Pick another model for the next message\. Your message is back in the box\./;

test('Auto refused after a model the chat saw refused: Default and a pick, not the refused model again', () => {
  const stream = autoRefusedStream();
  assert.match(stream[0], /"selectedModel":"gpt-example-9"/);
  assert.match(stream.find((l) => l.includes('session.error')), /Model \\"auto\\" is not available/);

  const { chat, spawns, refused } = makeChat({ model: 'gpt-example-9' });
  chat.send('x');
  spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  spawns[0].child.end(1, null);
  assert.equal(chat.model, 'auto');
  chat.send('x');
  assert.equal(modelArg(spawns[1]), '--model=auto');
  spawns[1].child.say(...stream);
  spawns[1].child.end(1, null);
  assert.deepEqual(refused, [['gpt-example-9', 'auto'], ['auto', undefined]]);
  assert.equal(chat.model, undefined);
  assert.match(lastNotice(chat), knownRefusedNotice);
  assert.doesNotMatch(lastNotice(chat), /refuses the next message too/);
  chat.send('x');
  assert.equal(modelArg(spawns[2]), undefined);
});

test('Auto refused on a session the log saw refuse its model: Default and a pick, not that model', () => {
  // A new tab on auto after a plain resume refused gpt-example-9 (SA-367): the log's refusals come in as refusedModels.
  const { chat, spawns, refused } = makeChat({ model: 'auto', refusedModels: ['GPT-Example-9'] });
  chat.send('x');
  spawns[0].child.say(...autoRefusedStream());
  spawns[0].child.end(1, null);
  assert.deepEqual(refused, [['auto', undefined]]);
  assert.equal(chat.model, undefined);
  assert.match(lastNotice(chat), knownRefusedNotice);

  // A model known to be refused that has nothing to do with this refusal changes nothing (SA-357's path as before).
  const b = makeChat({ model: 'gpt-example-9', refusedModels: ['claude-example-4.5'] });
  b.chat.send('x');
  b.spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  b.spawns[0].child.end(1, null);
  assert.deepEqual(b.refused, [['gpt-example-9', 'auto']]);
  assert.match(lastNotice(b.chat), /model picker is on auto again\./);
});

test('a model known to be refused that a turn then goes through on may be gone back to again', () => {
  // With --model: the account has gpt-example-9 again, so it is the last good turn's model to go back to.
  const { chat, spawns, refused } = makeChat({ model: 'gpt-example-9', refusedModels: ['gpt-example-9'] });
  chat.send('works');
  ok(spawns[0].child);
  chat.setModel('auto');
  chat.send('x');
  spawns[1].child.say(...autoRefusedStream());
  spawns[1].child.end(1, null);
  assert.deepEqual(refused, [['auto', 'gpt-example-9']]);
  assert.equal(chat.model, 'gpt-example-9');

  // With no --model: the turn ran on the session's model, which session.resume named.
  const b = makeChat({ refusedModels: ['gpt-example-9'] });
  b.chat.send('works');
  b.spawns[0].child.say({ type: 'session.resume', data: { selectedModel: 'gpt-example-9', context: { cwd: 'C:\\work\\demo' } }, id: 'r' });
  ok(b.spawns[0].child);
  b.chat.setModel('auto');
  b.chat.send('x');
  b.spawns[1].child.say(...autoRefusedStream());
  b.spawns[1].child.end(1, null);
  assert.deepEqual(b.refused, [['auto', 'gpt-example-9']]);
  assert.equal(b.chat.model, 'gpt-example-9');
});

// SA-371: a chat whose tab hears when the account may allow only Auto (said), and the state it is read from (states).
const makeAutoChat = (overrides = {}) => {
  const said = [];
  const states = [];
  const c = makeChat({ onAutoOnly: (state, on) => (states.push(state), said.push(on)), ...overrides });
  return { ...c, said, states };
};
const BOTH = { explicitRefused: true, autoWorked: true };
const resumedOn = (model) => ({ type: 'session.resume', data: { selectedModel: model, context: { cwd: 'C:\\work\\demo' } }, id: 'r' });

test('autoOnly: on once an Auto turn goes through after a refusal, off once another model does', () => {
  const { chat, spawns, said, states } = makeAutoChat({ model: 'gpt-example-9' });
  assert.equal(chat.autoOnly, false);
  chat.send('x');
  spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  spawns[0].child.end(1, null);
  // Refused, but Auto has not gone through yet: no hint, and the tab hears of the refusal.
  assert.equal(chat.model, 'auto');
  assert.equal(chat.autoOnly, false);
  assert.deepEqual(said, [false]);
  assert.deepEqual(states, [{ explicitRefused: true, autoWorked: false }]);
  chat.send('x');
  ok(spawns[1].child);
  assert.equal(chat.autoOnly, true);
  assert.deepEqual(said, [false, true]);
  assert.deepEqual(chat.autoOnlyState, BOTH);
  // Another Auto turn keeps it, and says nothing new.
  chat.send('x');
  ok(spawns[2].child);
  assert.equal(chat.autoOnly, true);
  assert.deepEqual(said, [false, true]);
  // A turn that goes through on an explicit model: the account allows more than Auto.
  chat.setModel('claude-example-4.5');
  chat.send('x');
  ok(spawns[3].child);
  assert.equal(chat.autoOnly, false);
  assert.deepEqual(said, [false, true, false]);
  assert.deepEqual(states.at(-1), { explicitRefused: false, autoWorked: true });
});

test('onTurnStart: the tab hears as each turn starts, before the chat says anything of it (SA-371)', () => {
  const order = [];
  const { chat, spawns } = makeChat({
    model: 'gpt-example-9',
    onTurnStart: () => order.push(`start ${spawns.length}`),
    onAutoOnly: (_state, on) => order.push(`said ${on}`),
  });
  chat.send('x');
  spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  spawns[0].child.end(1, null);
  chat.send('x');
  ok(spawns[1].child);
  assert.deepEqual(order, ['start 0', 'said false', 'start 1', 'said true']);
});

test('autoOnly: a chat seeded between a refusal and the first Auto turn keeps the refusal (SA-371)', () => {
  const a = makeAutoChat({ autoOnlyState: { explicitRefused: true, autoWorked: false } });
  assert.equal(a.chat.autoOnly, false);
  a.chat.setModel('auto');
  a.chat.send('x');
  ok(a.spawns[0].child);
  assert.equal(a.chat.autoOnly, true);
  assert.deepEqual(a.said, [true]);
  // Seeded with Auto having worked but no refusal standing: an Auto turn alone says nothing.
  const b = makeAutoChat({ model: 'auto', autoOnlyState: { explicitRefused: false, autoWorked: true } });
  b.chat.send('x');
  ok(b.spawns[0].child);
  assert.equal(b.chat.autoOnly, false);
  // syncAutoOnly takes the log's state, and tells the tab nothing.
  b.chat.syncAutoOnly(BOTH);
  assert.equal(b.chat.autoOnly, true);
  b.chat.syncAutoOnly(undefined);
  assert.equal(b.chat.autoOnly, false);
  assert.deepEqual(b.said, []);
});

test('autoOnly: a Default turn counts by the model session.resume names, and counts for nothing without one', () => {
  const a = makeAutoChat({ autoOnlyState: BOTH });
  assert.equal(a.chat.autoOnly, true);
  a.chat.send('x');
  ok(a.spawns[0].child);
  assert.equal(a.chat.autoOnly, true, 'no model known: unchanged');
  a.chat.send('x');
  a.spawns[1].child.say(resumedOn('auto'));
  ok(a.spawns[1].child);
  assert.equal(a.chat.autoOnly, true);
  a.chat.send('x');
  a.spawns[2].child.say(resumedOn('gpt-example-9'));
  ok(a.spawns[2].child);
  assert.equal(a.chat.autoOnly, false);
  assert.deepEqual(a.said, [false]);
});

test('autoOnly: the log seeds it; an explicit success, a new refusal, or Auto refused turns it off', () => {
  // Seeded, then a turn that goes through on an explicit model.
  const a = makeAutoChat({ model: 'gpt-example-9', autoOnlyState: BOTH });
  a.chat.send('x');
  ok(a.spawns[0].child);
  assert.equal(a.chat.autoOnly, false);
  assert.deepEqual(a.said, [false]);

  // Seeded, then another explicit refusal: off until Auto goes through again after it.
  const b = makeAutoChat({ model: 'gpt-example-9', autoOnlyState: BOTH });
  b.chat.send('x');
  b.spawns[0].child.say(...lines('copilot-stream', 'model-refused.jsonl'));
  b.spawns[0].child.end(1, null);
  assert.equal(b.chat.autoOnly, false);
  b.chat.send('x');
  ok(b.spawns[1].child);
  assert.equal(b.chat.autoOnly, true);
  assert.deepEqual(b.said, [false, true]);

  // Seeded, then Auto refused too: "may allow only Auto" would be wrong.
  const c = makeAutoChat({ model: 'auto', autoOnlyState: BOTH, refusedModels: ['gpt-example-9'] });
  c.chat.send('x');
  c.spawns[0].child.say(...autoRefusedStream());
  c.spawns[0].child.end(1, null);
  assert.equal(c.chat.autoOnly, false);
  assert.deepEqual(c.said, [false]);

  // Seeded with Auto already known refused: off from the start.
  assert.equal(makeAutoChat({ autoOnlyState: BOTH, refusedModels: ['Auto'] }).chat.autoOnly, false);

  // A failure that is no refusal changes nothing.
  const d = makeAutoChat({ model: 'gpt-example-9', autoOnlyState: BOTH });
  d.chat.send('x');
  d.spawns[0].child.say({ type: 'session.error', data: { message: 'Rate limited.' }, id: 'e' });
  d.spawns[0].child.end(1, null);
  assert.equal(d.chat.autoOnly, true);
  assert.deepEqual(d.said, []);
});

test('the chat bar: the session model stays marked last used and Default stays pickable while a Copilot chat runs', () => {
  const lastUsed = { model: true, modelDefaultPickable: true, modelDefaultAlways: true };
  const running = { running: true, busy: true, queued: 0, mode: 'read' };
  const s = chatStateMessage(running, 'read', 0, false, 'gpt-6.2-sol', undefined, undefined, 0, lastUsed);
  assert.equal(s.modelLastUsed, true);
  assert.equal(s.modelDefaultPickable, true);
  assert.equal(s.model, 'gpt-6.2-sol');
  // A Claude Code chat's are as before: only with no chat.
  const claude = chatStateMessage(running, 'ask', 0, false, 'opus', undefined, undefined, 0, { model: true, modelDefaultPickable: true });
  assert.equal(claude.modelLastUsed, false);
  assert.equal(claude.modelDefaultPickable, false);
});

// ---------- the model the session was last set to ----------

test('selectedModel: the last session.model_change, auto included; the answering model stays `model`', () => {
  const text = read('copilot-models', 'model-change.jsonl');
  const s = parseCopilotSession(text, 'f', 'a1b2c3d4-0000-4000-8000-00000000c0de');
  assert.equal(s.selectedModel, 'gpt-example-6.2-sol');
  assert.equal(s.model, 'gpt-example-6.2-sol');
  assert.equal(s.promptCount, 2);
  // Before the second change: auto as set, while `model` is the one Auto picked.
  const first = text.split('\n').slice(0, 5).join('\n');
  const t = parseCopilotSession(first, 'f', 'x');
  assert.equal(t.selectedModel, 'auto');
  assert.equal(t.model, 'mai-example-2-flash');
  // session.start's selectedModel when there is no change after it.
  const started = parseCopilotSession(JSON.stringify({ type: 'session.start', data: { selectedModel: 'claude-example-5.5' } }) + '\n', 'f', 'y');
  assert.equal(started.selectedModel, 'claude-example-5.5');
  // None recorded: none.
  assert.equal(parseCopilotSession('', 'f', 'z').selectedModel, undefined);
});

test('a model Copilot CLI refused is never the model the session was set to, though the log records the change to it', () => {
  // Copilot CLI 1.0.122 (SA-357): a refused --model is written as session.model_change(s), then a session.error, and
  // no turn; a later resume with no --model is refused the same way; then --model=auto goes through.
  const all = lines('copilot-models', 'model-refused-log.jsonl');
  const upTo = (id) => all.slice(0, all.findIndex((l) => l.includes(`"id":"${id}"`)) + 1).join('\n') + '\n';
  const parse = (text) => parseCopilotSession(text, 'f', 'a1b2c3d4-0000-4000-8000-0000000000e9');

  // After the refusal of gpt-example-9, of claude-example-4.5, and of claude-example-4.5 again on a plain resume: auto,
  // and `model` stays the one that last answered.
  for (const id of ['rl-12', 'rl-16', 'rl-19']) {
    const s = parse(upTo(id));
    assert.equal(s.selectedModel, 'auto', id);
    assert.equal(s.model, 'mai-example-2-flash', id);
    assert.equal(s.promptCount, 1, id);
  }
  // A change at the end of the log that nothing refused (yet) counts, as before.
  assert.equal(parse(upTo('rl-10')).selectedModel, 'gpt-example-9');
  // Then a turn under auto: auto, two prompts.
  const s = parse(all.join('\n') + '\n');
  assert.equal(s.selectedModel, 'auto');
  assert.equal(s.model, 'mai-example-2-flash');
  assert.equal(s.promptCount, 2);

  // A new session whose --model was refused: session.start carries it as selectedModel, and the error follows.
  const fresh = [
    { type: 'session.start', data: { sessionId: 'x', copilotVersion: '1.0.122', selectedModel: 'gpt-example-9', context: { cwd: 'C:\\work\\demo' } }, id: 'n1' },
    { type: 'session.info', data: { infoType: 'search_subagent_exploration_guidance', message: 'Synthetic.' }, id: 'n2' },
    { type: 'session.error', data: { errorType: 'query', message: 'Execution failed: Model "gpt-example-9" is not available.' }, id: 'n3' },
    { type: 'session.shutdown', data: { shutdownType: 'routine', totalPremiumRequests: 0 }, id: 'n4' },
  ];
  const n = parse(fresh.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(n.selectedModel, undefined);
  assert.equal(n.model, undefined);
  // Another error leaves the setting alone.
  const other = parse(
    [fresh[0], { type: 'session.error', data: { message: 'Rate limited.' }, id: 'n5' }].map((r) => JSON.stringify(r)).join('\n') + '\n',
  );
  assert.equal(other.selectedModel, 'gpt-example-9');
});

test('a refused model goes back to the model the session was on just before it, even one no turn ran under', () => {
  const parse = (records) => parseCopilotSession(records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'f', 'a1b2c3d4-0000-4000-8000-0000000000ea');
  const change = (id, previousModel, newModel) => ({ type: 'session.model_change', data: { source: 'startup', previousModel, newModel }, id });
  const refusal = (id, model) => ({ type: 'session.error', data: { errorType: 'query', message: `Execution failed: Model "${model}" is not available.` }, id });
  const ranOnAuto = [
    { type: 'session.start', data: { copilotVersion: '1.0.122', selectedModel: 'auto', context: { cwd: 'C:\\work\\demo' } }, id: 'p1' },
    { type: 'session.auto_mode_resolved', data: { chosenModel: 'mai-example-2-flash' }, id: 'p2' },
    { type: 'user.message', data: { content: 'Say one word.' }, id: 'p3' },
    { type: 'assistant.message', data: { model: 'mai-example-2-flash', content: 'Word.' }, id: 'p4' },
  ];

  // A turn under auto, then a change to model-a that no turn ran under (a /model and a quit, say), then a refused
  // model-b: the session was on model-a, not auto.
  const s = parse([...ranOnAuto, change('p5', 'auto', 'model-a'), change('p6', 'model-a', 'model-b'), refusal('p7', 'model-b')]);
  assert.equal(s.selectedModel, 'model-a');
  assert.equal(s.model, 'model-a');

  // Two changes to the refused model (1.0.122 writes a second one for the reasoning effort) go together.
  const twice = parse([...ranOnAuto, change('p5', 'auto', 'model-a'), change('p6', 'model-a', 'model-b'), change('p7', 'model-b', 'model-b'), refusal('p8', 'model-b')]);
  assert.equal(twice.selectedModel, 'model-a');
  assert.equal(twice.model, 'model-a');

  // A new session whose start model no turn ran under, then a refused change: session.start's.
  const started = parse([ranOnAuto[0], change('p5', 'auto', 'model-b'), refusal('p6', 'model-b')]);
  assert.equal(started.selectedModel, 'auto');
  assert.equal(started.model, 'auto');

  // An un-run change to model-b, then a refused --model=model-b: both changes go, back to the auto the turn ran
  // under. model is what that turn resolved to, the same as with no change at all.
  const same = parse([...ranOnAuto, change('p5', 'auto', 'model-b'), change('p6', 'model-b', 'model-b'), refusal('p7', 'model-b')]);
  assert.equal(same.selectedModel, 'auto');
  assert.equal(same.model, 'mai-example-2-flash');
  assert.equal(same.model, parse(ranOnAuto).model);

  // A later turn confirms the setting it ran under, and a refusal after it goes back to that one.
  const ran = parse([...ranOnAuto, change('p5', 'auto', 'model-a'), { type: 'assistant.turn_start', data: {}, id: 'p6' }, change('p7', 'model-a', 'model-b'), refusal('p8', 'model-b')]);
  assert.equal(ran.selectedModel, 'model-a');
});

test('a model a turn ran under and a plain resume then refuses: the setting goes back to the one before it, or auto', () => {
  // The record shapes are Copilot CLI 1.0.122's (SA-357). That a resume with no --model writes this session.resume +
  // session.error pair to the session log is inferred from SA-357's stdout, not seen in a log; a log without the pair
  // parses exactly as before (checked below), so if the inference is wrong nothing changes.
  const all = lines('copilot-models', 'model-withdrawn-log.jsonl');
  const at = (id) => all.findIndex((l) => l.includes(`"id":"${id}"`));
  const parse = (ls) => parseCopilotSession(ls.join('\n') + '\n', 'f', 'a1b2c3d4-0000-4000-8000-0000000000eb');

  // Turns under auto, then under gpt-example-9, then a plain resume refused for gpt-example-9: auto. `model` stays the
  // model that last answered.
  const s = parse(all);
  assert.equal(s.selectedModel, 'auto');
  assert.equal(s.model, 'gpt-example-9');
  assert.equal(s.promptCount, 2);

  // Without the resume + refusal pair: exactly as on dev, the model the last turn ran under.
  const before = parse(all.slice(0, at('wd-16')));
  assert.equal(before.selectedModel, 'gpt-example-9');
  assert.equal(before.model, 'gpt-example-9');
  const noPair = parse(all.filter((l) => !l.includes('"id":"wd-16"') && !l.includes('"id":"wd-17"')));
  assert.equal(noPair.selectedModel, 'gpt-example-9');

  // A session that only ever ran on the refused model: auto, not the refused model and not unset.
  const onlyX = all
    .slice(at('wd-08'))
    .map((l) => l.replace('"selectedModel":"auto"', '"selectedModel":"gpt-example-9"'))
    .filter((l) => !l.includes('"type":"session.model_change"'));
  onlyX[0] = onlyX[0].replace('"type":"session.resume"', '"type":"session.start"');
  const only = parse(onlyX);
  assert.equal(only.selectedModel, 'auto');
  assert.equal(only.model, 'gpt-example-9');

  // A later turn that goes through under --model=auto is the setting from then on.
  const later = [
    JSON.stringify({ type: 'session.model_change', data: { source: 'startup', newModel: 'auto', previousModel: 'gpt-example-9' }, id: 'wd-19' }),
    JSON.stringify({ type: 'session.auto_mode_resolved', data: { chosenModel: 'mai-example-2-flash' }, id: 'wd-20' }),
    JSON.stringify({ type: 'user.message', data: { content: 'Once more.' }, id: 'wd-21' }),
  ];
  assert.equal(parse([...all, ...later]).selectedModel, 'auto');
  // And a later --model=gpt-example-9 that a turn runs under again (the account got it back) is that model again.
  const back = [
    JSON.stringify({ type: 'session.model_change', data: { source: 'startup', newModel: 'gpt-example-9', previousModel: 'gpt-example-9' }, id: 'wd-19' }),
    JSON.stringify({ type: 'user.message', data: { content: 'Once more.' }, id: 'wd-20' }),
  ];
  assert.equal(parse([...all, ...back]).selectedModel, 'gpt-example-9');

  // An error that names the model but is not a refusal, and a refusal of another model, change nothing.
  const swap = (message) => all.map((l) => (l.includes('"id":"wd-17"') ? l.replace(/"message":"(?:[^"\\]|\\.)*"/, JSON.stringify({ message }).slice(1, -1)) : l));
  assert.equal(parse(swap('Rate limited while calling "gpt-example-9".')).selectedModel, 'gpt-example-9');
  assert.equal(parse(swap('Execution failed: Model "claude-example-4.5" is not available.')).selectedModel, 'gpt-example-9');

  // A --model=gpt-example-9 refused after turns ran under it: the change goes, and so does the setting it repeated.
  const again = [
    ...all.slice(0, at('wd-16')),
    JSON.stringify({ type: 'session.model_change', data: { source: 'startup', newModel: 'gpt-example-9', previousModel: 'gpt-example-9' }, id: 'wd-19' }),
    all[at('wd-17')],
  ];
  const a = parse(again);
  assert.equal(a.selectedModel, 'auto');
  assert.equal(a.model, 'gpt-example-9');

  // Auto itself refused with nothing else run under: unset (Default), never auto again.
  const autoOnly = [all[0], all[2], all[4], JSON.stringify({ type: 'session.error', data: { errorType: 'query', message: 'Execution failed: Model "auto" is not available.' }, id: 'wd-19' })];
  assert.equal(parse(autoOnly).selectedModel, undefined);
});

test('a refused --model whose id starts with the one turns ran under: the setting goes back to that one', () => {
  // claude-sonnet-4 and claude-sonnet-4.5 are two models: a refusal of the longer id is no refusal of the shorter one.
  const parse = (records) => parseCopilotSession(records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'f', 'a1b2c3d4-0000-4000-8000-0000000000ec');
  for (const [short, long] of [
    ['claude-sonnet-4', 'claude-sonnet-4.5'],
    ['gpt-5', 'gpt-5-mini'],
    ['gpt-5.1', 'gpt-5.1-codex'],
  ]) {
    const ran = [
      { type: 'session.start', data: { copilotVersion: '1.0.122', selectedModel: short, context: { cwd: 'C:\\work\\demo' } }, id: 'q1' },
      { type: 'user.message', data: { content: 'Say one word.' }, id: 'q2' },
      { type: 'assistant.message', data: { model: short, content: 'Word.' }, id: 'q3' },
    ];
    const s = parse([
      ...ran,
      { type: 'session.resume', data: { selectedModel: short, context: { cwd: 'C:\\work\\demo' } }, id: 'q4' },
      { type: 'session.model_change', data: { source: 'startup', previousModel: short, newModel: long }, id: 'q5' },
      { type: 'session.error', data: { errorType: 'query', message: `Execution failed: Model "${long}" is not available.` }, id: 'q6' },
    ]);
    assert.equal(s.selectedModel, short, long);
    assert.equal(s.model, short, long);
    // And a plain resume refused for the longer id leaves the shorter setting alone.
    // As in the real log, the plain resume writes its session.resume record before the error.
    const plain = parse([
      ...ran,
      { type: 'session.resume', data: { selectedModel: short, context: { cwd: 'C:\\work\\demo' } }, id: 'q4' },
      { type: 'session.error', data: { errorType: 'query', message: `Execution failed: Model "${long}" is not available.` }, id: 'q5' },
    ]);
    assert.equal(plain.selectedModel, short, `${long}, plain resume`);
  }
});

test('refusedModels: the models the log saw refused, less any a turn ran under since', () => {
  const parse = (ls) => parseCopilotSession(ls.join('\n') + '\n', 'f', 'a1b2c3d4-0000-4000-8000-0000000000ed');
  // A refused --model, a refused change, and the same refused on a plain resume; then a turn under auto.
  assert.deepEqual(parse(lines('copilot-models', 'model-refused-log.jsonl')).refusedModels, ['gpt-example-9', 'claude-example-4.5']);

  // A plain resume refused for the model turns ran under (SA-367).
  const withdrawn = lines('copilot-models', 'model-withdrawn-log.jsonl');
  assert.deepEqual(parse(withdrawn).refusedModels, ['gpt-example-9']);
  // Then --model=auto refused too: both.
  const autoToo = [
    JSON.stringify({ type: 'session.resume', data: { selectedModel: 'gpt-example-9', context: { cwd: 'C:\\work\\demo' } }, id: 'wd-19' }),
    JSON.stringify({ type: 'session.model_change', data: { source: 'startup', newModel: 'auto', previousModel: 'gpt-example-9' }, id: 'wd-20' }),
    JSON.stringify({ type: 'session.error', data: { errorType: 'query', message: 'Execution failed: Model "auto" is not available.' }, id: 'wd-21' }),
  ];
  assert.deepEqual(parse([...withdrawn, ...autoToo]).refusedModels, ['gpt-example-9', 'auto']);
  // A later turn under gpt-example-9 (the account got it back) takes it out; with none left, unset.
  const back = [
    JSON.stringify({ type: 'session.model_change', data: { source: 'startup', newModel: 'gpt-example-9', previousModel: 'gpt-example-9' }, id: 'wd-19' }),
    JSON.stringify({ type: 'user.message', data: { content: 'Once more.' }, id: 'wd-20' }),
  ];
  assert.equal(parse([...withdrawn, ...back]).refusedModels, undefined);
  // A turn with no change runs on the model session.resume named: that one goes too.
  const plain = [
    JSON.stringify({ type: 'session.resume', data: { selectedModel: 'gpt-example-9', context: { cwd: 'C:\\work\\demo' } }, id: 'wd-19' }),
    JSON.stringify({ type: 'user.message', data: { content: 'Once more.' }, id: 'wd-20' }),
  ];
  assert.equal(parse([...withdrawn, ...plain]).refusedModels, undefined);
  // A refused --model (gpt-example-9), then a plain resume that session.resume says is on it, and a turn goes through:
  // no change was ever confirmed onto gpt-example-9, so only session.resume says what that turn ran under.
  const refusedFlag = lines('copilot-models', 'model-refused-log.jsonl').slice(0, 12);
  assert.deepEqual(parse(refusedFlag).refusedModels, ['gpt-example-9']);
  const resumedOnIt = [
    JSON.stringify({ type: 'session.resume', data: { selectedModel: 'gpt-example-9', context: { cwd: 'C:\\work\\demo' } }, id: 'rf-13' }),
    JSON.stringify({ type: 'user.message', data: { content: 'Once more.' }, id: 'rf-14' }),
  ];
  assert.equal(parse([...refusedFlag, ...resumedOnIt]).refusedModels, undefined);
  // A change at the end of the log that no turn ran under does not.
  const unrun = [JSON.stringify({ type: 'session.model_change', data: { source: 'startup', newModel: 'gpt-example-9', previousModel: 'auto' }, id: 'wd-19' })];
  assert.deepEqual(parse([...withdrawn, ...unrun]).refusedModels, ['gpt-example-9']);
  // An error that is no refusal adds nothing.
  assert.equal(parse([withdrawn[0], JSON.stringify({ type: 'session.error', data: { message: 'Rate limited.' }, id: 'x' })]).refusedModels, undefined);
});

test('autoOnly: the log saw models refused and only Auto go through after them (SA-371)', () => {
  const parsed = (ls) => parseCopilotSession(ls.join('\n') + '\n', 'f', 'a1b2c3d4-0000-4000-8000-0000000000ed');
  // What the picker goes by: whether autoOnlyHolds, else undefined (as the log gives no state).
  const parse = (ls) => {
    const s = parsed(ls);
    return { autoOnly: s.autoOnlyState ? autoOnlyHolds(s.autoOnlyState, s.refusedModels) : undefined, state: s.autoOnlyState };
  };
  const refusedLog = lines('copilot-models', 'model-refused-log.jsonl');
  // Two models refused, then a turn under auto.
  assert.equal(parse(refusedLog).autoOnly, true);
  assert.deepEqual(parse(refusedLog).state, { explicitRefused: true, autoWorked: true });
  // The same log cut before that last Auto turn: refused, but Auto has not gone through since. The refusal is kept
  // apart, so a chat seeded from it shows the hint once its first Auto turn goes through.
  assert.equal(parse(refusedLog.slice(0, 19)).autoOnly, false);
  assert.deepEqual(parse(refusedLog.slice(0, 19)).state, { explicitRefused: true, autoWorked: false });
  // An explicit model that goes through after the Auto turn.
  const explicit = [
    JSON.stringify({ type: 'session.model_change', data: { source: 'startup', newModel: 'gpt-example-8', previousModel: 'auto' }, id: 'ao-1' }),
    JSON.stringify({ type: 'user.message', data: { content: 'Once more.' }, id: 'ao-2' }),
  ];
  assert.equal(parse([...refusedLog, ...explicit]).autoOnly, undefined);
  // Auto refused after it: not only Auto either.
  const autoRefused = [
    JSON.stringify({ type: 'session.resume', data: { selectedModel: 'auto', context: { cwd: 'C:\\work\\demo' } }, id: 'ao-3' }),
    JSON.stringify({ type: 'session.error', data: { errorType: 'query', message: 'Execution failed: Model "auto" is not available.' }, id: 'ao-4' }),
  ];
  assert.equal(parse([...refusedLog, ...autoRefused]).autoOnly, false);
  // A model withdrawn after turns ran under it, and no Auto turn since: the refusal stands, Auto has not worked.
  assert.deepEqual(parse(lines('copilot-models', 'model-withdrawn-log.jsonl')), { autoOnly: false, state: { explicitRefused: true, autoWorked: false } });
  assert.equal(parse(lines('copilot-models', 'model-change.jsonl')).autoOnly, undefined);
});

test('the existing Copilot CLI fixtures still parse, and give the model they were set to', () => {
  const dir = path.join(fixtures, 'copilot-cli');
  const got = {};
  for (const id of fs.readdirSync(dir)) {
    const s = parseCopilotSession(read('copilot-cli', id, 'events.jsonl'), 'f', id, read('copilot-cli', id, 'workspace.yaml'));
    got[id] = [s.selectedModel, s.model];
    assert.equal(s.refusedModels, undefined, id);
    assert.equal(s.autoOnlyState, undefined, id);
  }
  assert.deepEqual(got, {
    '3f2a9c1e-0b7d-4e55-9a41-6c2d8e1f7a10': ['claude-sonnet-4.5', 'claude-sonnet-4.5'],
    'b380c8e3-1729-4e04-a560-1517aa38fb97': ['auto', 'mai-code-1.1-flash'],
  });
});

test("a Copilot CLI tab's new chat gets the models the session's log saw refused (tabChat)", () => {
  // out/transcriptPanel.js, loaded against a stand-in for the vscode module that it only needs at load time.
  const Module = require('module');
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  let TranscriptPanels;
  try {
    ({ TranscriptPanels } = require(path.join(__dirname, '..', 'out', 'transcriptPanel.js')));
  } finally {
    Module._load = originalLoad;
  }
  // Catch the options the tab's chat is made with; the chat is still a CopilotChat.
  const copilotChat = require('../out/copilotChat');
  const made = [];
  copilotChat.CopilotChat = class extends CopilotChat {
    constructor(opts) {
      super(opts);
      made.push(opts);
    }
  };
  try {
    const panels = Object.create(TranscriptPanels.prototype);
    panels.defaultsProber = { answer: () => undefined };
    const chat = panels.tabChat({ session: { id: ID, source: 'copilot-cli', refusedModels: ['gpt-example-9', 'auto'] } });
    assert.ok(chat instanceof CopilotChat);
    assert.equal(made.length, 1);
    assert.deepEqual(made[0].refusedModels, ['gpt-example-9', 'auto']);
    // A session whose log saw none refused gives none.
    panels.tabChat({ session: { id: ID, source: 'copilot-cli' } });
    assert.equal(made[1].refusedModels, undefined);
    // SA-371: the state the account may allow only Auto is read from comes from the log.
    assert.equal(made[0].autoOnlyState, undefined);
    assert.equal(chat.autoOnly, false);
    const tab = { session: { id: ID, source: 'copilot-cli', autoOnlyState: { explicitRefused: true, autoWorked: true } } };
    assert.equal(panels.tabChat(tab).autoOnly, true);
    assert.deepEqual(made.at(-1).autoOnlyState, { explicitRefused: true, autoWorked: true });
    // A log with the refusal but no Auto turn since seeds both facts, so the next Auto turn shows the hint.
    const between = { session: { id: ID, source: 'copilot-cli', autoOnlyState: { explicitRefused: true, autoWorked: false } } };
    assert.equal(panels.tabChat(between).autoOnly, false);
    assert.deepEqual(made.at(-1).autoOnlyState, { explicitRefused: true, autoWorked: false });
  } finally {
    copilotChat.CopilotChat = CopilotChat;
  }
});

test("a Copilot CLI tab's only-Auto hint: its chat's word stands until the log has newer records, then the newer log wins (SA-371)", () => {
  const Module = require('module');
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  let TranscriptPanels;
  try {
    ({ TranscriptPanels } = require(path.join(__dirname, '..', 'out', 'transcriptPanel.js')));
  } finally {
    Module._load = originalLoad;
  }
  const panels = Object.create(TranscriptPanels.prototype);
  panels.defaultsProber = { answer: () => undefined };
  panels.terminalOut = new Map();
  panels.chatDefaults = () => undefined;
  panels.rewindState = () => ({ offered: false });
  panels.copilotModelList = () => ({ models: [], state: 'ready' });
  // What chatState sends the page for the model picker's hint.
  const sent = (tab) => panels.chatState(tab, tab.chat?.status).modelAutoOnly;
  const BOTH = { explicitRefused: true, autoWorked: true };
  const session = { id: ID, source: 'copilot-cli', autoOnlyState: { explicitRefused: true, autoWorked: false }, refusedModels: ['gpt-example-9'], lastTime: 1000 };

  // The log: refused, no Auto turn yet. No hint.
  const tab = { session };
  assert.equal(sent(tab), undefined);
  // The tab's chat: an Auto turn went through. Its word stands while the tab's log has nothing newer.
  const chat = panels.tabChat(tab);
  chat.opts.onAutoOnly(BOTH, true);
  assert.equal(sent(tab), true);
  tab.session = { ...session };
  assert.equal(sent(tab), true, 'a reload with no newer record changes nothing');
  // The log catches up with the chat's turn: the same answer, now from the log.
  tab.session = { ...session, autoOnlyState: BOTH, lastTime: 2000 };
  assert.equal(sent(tab), true);
  assert.equal(tab.chatAutoOnly, undefined);
  chat.opts.onAutoOnly(BOTH, true);

  // An explicit model goes through in the session outside this tab's chat (a terminal resume, say): the reloaded log
  // says so, the hint goes, the tab's running chat takes the log's state, and its next chat starts without it.
  tab.session = { ...session, autoOnlyState: undefined, refusedModels: undefined, lastTime: 3000 };
  assert.equal(sent(tab), undefined);
  assert.equal(tab.chatAutoOnly, undefined);
  assert.equal(chat.autoOnly, false);
  assert.deepEqual(chat.autoOnlyState, { explicitRefused: false, autoWorked: false });
  tab.chat = undefined;
  const next = panels.tabChat(tab);
  assert.equal(next.autoOnly, false);
  assert.equal(next.opts.autoOnlyState, undefined);

  // A Claude Code tab never gets the field.
  assert.equal(panels.chatState({ session: { id: ID, source: 'claude', autoOnlyState: BOTH } }, undefined).modelAutoOnly, undefined);

  // The timing gap: the log had no refusal. The tab's chat has a model refused and an Auto turn go through, and before
  // the tab reloads, an explicit model goes through in a terminal. The one reload brings both, and the log's state is
  // what it was before them, but its records are newer, so the log wins and the hint goes.
  const plain = { id: ID, source: 'copilot-cli', lastTime: 5000 };
  const gap = { session: plain };
  const gapChat = panels.tabChat(gap);
  gapChat.opts.onAutoOnly(BOTH, true);
  assert.equal(sent(gap), true);
  gap.session = { ...plain, lastTime: 7000 };
  assert.equal(sent(gap), undefined);
  assert.equal(gap.chatAutoOnly, undefined);
  assert.equal(gapChat.autoOnly, false);
  gap.chat = undefined;
  assert.equal(panels.tabChat(gap).opts.autoOnlyState, undefined);

  // A chat that speaks before the session has any record keeps its word until the log has one.
  const fresh = { session: { id: ID, source: 'copilot-cli' } };
  panels.tabChat(fresh).opts.onAutoOnly(BOTH, true);
  assert.equal(sent(fresh), true);
  fresh.session = { id: ID, source: 'copilot-cli', autoOnlyState: BOTH, refusedModels: ['gpt-example-9'], lastTime: 10 };
  assert.equal(sent(fresh), true);
  assert.equal(fresh.chatAutoOnly, undefined);
});

test("a Copilot CLI tab's only-Auto hint: the chat's word is tied to the log as it was when its turn started (SA-371)", () => {
  const Module = require('module');
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  let TranscriptPanels;
  try {
    ({ TranscriptPanels } = require(path.join(__dirname, '..', 'out', 'transcriptPanel.js')));
  } finally {
    Module._load = originalLoad;
  }
  const panels = Object.create(TranscriptPanels.prototype);
  panels.defaultsProber = { answer: () => undefined };
  panels.terminalOut = new Map();
  panels.chatDefaults = () => undefined;
  panels.rewindState = () => ({ offered: false });
  panels.copilotModelList = () => ({ models: [], state: 'ready' });
  const sent = (tab) => panels.chatState(tab, tab.chat?.status).modelAutoOnly;
  const REFUSED = { explicitRefused: true, autoWorked: false };
  const BOTH = { explicitRefused: true, autoWorked: true };
  const session = { id: ID, source: 'copilot-cli', autoOnlyState: REFUSED, refusedModels: ['gpt-example-9'], lastTime: 5000 };

  // The copilot process outlives the 1.5 s reload debounce: the chat's Auto turn starts, an explicit model goes through
  // in a terminal, and a reload brings that before the chat's process has closed. Then the chat says "on". The log is
  // newer than the turn's start, so it wins, and the hint stays off.
  const linger = { session };
  const chat = panels.tabChat(linger);
  chat.opts.onTurnStart();
  linger.session = { ...session, autoOnlyState: undefined, refusedModels: undefined, lastTime: 6000 };
  chat.opts.onAutoOnly(BOTH, true);
  assert.equal(sent(linger), undefined);
  assert.equal(linger.chatAutoOnly, undefined);
  assert.equal(chat.autoOnly, false);
  linger.chat = undefined;
  assert.equal(panels.tabChat(linger).opts.autoOnlyState, undefined);

  // A reload in the middle of the tab's own Auto turn: the log has the turn's first records but not yet the one that
  // confirms it, so the hint follows the log (off) for a moment. The chat's word is older than that reload, so the log
  // still decides; once the turn's records land, the log says Auto worked, and the hint is on.
  const own = { session };
  const ownChat = panels.tabChat(own);
  ownChat.opts.onTurnStart();
  own.session = { ...session, lastTime: 5500 };
  assert.equal(sent(own), undefined, 'mid-turn, the hint follows the log');
  ownChat.opts.onAutoOnly(BOTH, true);
  assert.equal(sent(own), undefined, 'until the turn has landed');
  own.session = { ...session, autoOnlyState: BOTH, lastTime: 6500 };
  assert.equal(sent(own), true);
  own.chat = undefined;
  assert.deepEqual(panels.tabChat(own).opts.autoOnlyState, BOTH);

  // A turn with no reload in it: the chat's word stands until the log has the turn.
  const quick = { session };
  const quickChat = panels.tabChat(quick);
  quickChat.opts.onTurnStart();
  quickChat.opts.onAutoOnly(BOTH, true);
  assert.equal(sent(quick), true);
  quick.session = { ...session, autoOnlyState: BOTH, lastTime: 5200 };
  assert.equal(sent(quick), true);
  assert.equal(quick.chatAutoOnly, undefined);
});
