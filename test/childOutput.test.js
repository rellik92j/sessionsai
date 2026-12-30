// What a child process prints, read as text with whole characters (src/childOutput.ts), and that no file in src reads a
// child's output some other way.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { onText } = require('../out/childOutput');
const { cutInside, halves, insideCharacter } = require('./helpers/splitOutput');

/** Characters of 1, 2, 3 and 4 bytes. */
const TEXT = 'a é 日本 🎨 z\n';

/** What onText gives for `chunks`, one entry for each call. */
function read(...chunks) {
  const stream = new EventEmitter();
  const got = [];
  onText(stream, (text) => got.push(text));
  chunks.forEach((chunk) => stream.emit('data', chunk));
  return got;
}

test('a text cut at any byte arrives whole', () => {
  const bytes = Buffer.from(TEXT);
  for (let at = 0; at <= bytes.length; at++) assert.equal(read(bytes.subarray(0, at), bytes.subarray(at)).join(''), TEXT, `cut at ${at}`);
});

test('byte by byte, each call has whole characters, and part of one makes no call', () => {
  assert.deepEqual(read(...[...Buffer.from(TEXT)].map((b) => Buffer.from([b]))), [...TEXT]);
  assert.deepEqual(read(Buffer.from('🎨').subarray(0, 3)), [], 'a last character never finished is dropped');
});

test('each stream has its own half character', () => {
  const [a, b] = [new EventEmitter(), new EventEmitter()];
  const got = { a: '', b: '' };
  onText(a, (text) => (got.a += text));
  onText(b, (text) => (got.b += text));
  const [a1, a2] = cutInside('ä日', '日');
  const [b1, b2] = cutInside('ö🎨', '🎨');
  a.emit('data', a1);
  b.emit('data', b1);
  a.emit('data', a2);
  b.emit('data', b2);
  assert.deepEqual(got, { a: 'ä日', b: 'ö🎨' });
});

test('text chunks pass as they are, and a stream that is not there is no error', () => {
  assert.deepEqual(read('é', '', 'x'), ['é', 'x']);
  onText(null, assert.fail);
  onText(undefined, assert.fail);
});

test('a byte that is not UTF-8 becomes a replacement character and does not hold up the line after it', () => {
  // é in a Windows code page, then a line end.
  assert.deepEqual(read(Buffer.from([0x63, 0xe9, 0x0a, 0x64])), ['c\uFFFD\nd']);
  assert.equal(read(Buffer.from([0x63, 0xe9]), Buffer.from('\nd')).join(''), 'c\uFFFD\nd');
});

test("the tests' own cuts are inside a character", () => {
  for (const text of ['é at the start', 'at the end é', TEXT]) {
    const [first] = halves(text);
    assert.ok(insideCharacter(Buffer.from(text), first.length), text);
  }
  assert.deepEqual(halves('abcd').map(String), ['ab', 'cd']);
});

// ------------------------------------------------------------------ no other way

const SRC = path.join(__dirname, '..', 'src');
/** An expression that names a child's output. */
const OUTPUT = /\bstd(out|err|io)\b/;

/**
 * Whether `call`, in `file`, is the Copilot runtime's stdout: a listener that hands its chunk to `rt.data` and uses it for
 * nothing else. Its messages are counted in bytes (FrameReader), so they are not turned into text here.
 */
function isRuntimeStdout(file, call) {
  const listener = call.arguments[1];
  const chunk = listener && ts.isArrowFunction(listener) && listener.parameters.length === 1 ? listener.parameters[0].name.getText() : undefined;
  if (file !== 'copilotChat.ts' || !chunk) return false;
  let given = 0;
  let other = 0;
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === chunk) {
      if (ts.isCallExpression(node.parent) && node.parent.expression.getText() === 'rt.data' && node.parent.arguments[0] === node) given++;
      else other++;
    }
    ts.forEachChild(node, visit);
  };
  visit(listener.body);
  return given === 1 && other === 0;
}

/** Each place in `text`, the source of `file`, that reads a child's output without onText. */
function otherReaders(file, text) {
  if (file === 'childOutput.ts') return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const wrong = [];
  const refuse = (node, how) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    wrong.push(`src/${file}:${line} ${how}. Read a child's stdout or stderr with onText from src/childOutput.ts, which keeps a character whole when it is cut between two chunks.`);
  };
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
      const [first] = node.arguments;
      // On any object, since a stream can have been given another name.
      if (/^(on|once|addListener|prependListener)$/.test(name) && first && ts.isStringLiteralLike(first) && /^(data|readable)$/.test(first.text) && !isRuntimeStdout(file, node)) refuse(node, `listens for '${first.text}'`);
      if (name === 'setEncoding') refuse(node, 'uses setEncoding');
      if (name === 'pipe' && OUTPUT.test(callee.getText())) refuse(node, "pipes a child's output");
      if (name === 'createInterface' && node.arguments.some((a) => OUTPUT.test(a.getText()))) refuse(node, "reads a child's output with createInterface");
    }
    if (ts.isForOfStatement(node) && node.awaitModifier && OUTPUT.test(node.expression.getText())) refuse(node, "loops over a child's output");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return wrong;
}

test("no file in src reads a child's output except with onText", () => {
  const files = fs.readdirSync(SRC, { recursive: true }).map(String).filter((f) => /\.tsx?$/.test(f));
  assert.ok(files.length > 50);
  assert.deepEqual(files.flatMap((f) => otherReaders(f.replace(/\\/g, '/'), fs.readFileSync(path.join(SRC, f), 'utf8'))), []);
});

test('that check sees each other way, and names the file, the line and onText', () => {
  for (const text of [
    "child.stdout?.on('data', (chunk) => (out += String(chunk)));",
    "child.stderr.once('data', f);",
    "proc.stdout!.addListener('data', f);",
    "child.stdout.on('readable', f);",
    "const { stdout } = child; stdout.on('data', f);",
    "const out = child.stdout; out?.on('data', f);",
    "child.stdio[1].on('data', f);",
    "child.stdout?.setEncoding('utf8');",
    'child.stderr.pipe(decoder);',
    'readline.createInterface({ input: child.stdout });',
    'createInterface(child.stdout);',
    'async function f() { for await (const chunk of child.stdout) out += chunk; }',
  ]) {
    const [found, ...more] = otherReaders('other.ts', `// A file.\n\n${text}`);
    assert.match(found ?? '', /^src\/other\.ts:3 .* with onText from src\/childOutput\.ts/, text);
    assert.deepEqual(more, [], text);
  }
  assert.deepEqual(otherReaders('other.ts', "onText(child.stdout, f);\nchild.on('exit', f);\nchild.stdin.on('error', f);\ncreateInterface({ input: createReadStream(file) });"), []);
});

test("the Copilot runtime's stdout is the one exception, only while its bytes go to rt.data alone", () => {
  const runtime = "child.stdout?.on('data', (chunk) => { this.lastActivity = Date.now(); rt.data(chunk); });";
  assert.deepEqual(otherReaders('copilotChat.ts', runtime), []);
  assert.equal(otherReaders('other.ts', runtime).length, 1);
  for (const text of [runtime.replace('rt.data(chunk)', 'rt.data(String(chunk))'), runtime.replace('rt.data(chunk)', 'rt.data(chunk); log(chunk)'), "child.stderr?.on('data', (chunk) => log(chunk));"]) {
    assert.equal(otherReaders('copilotChat.ts', text).length, 1, text);
  }
});
