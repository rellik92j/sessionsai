// The `/` menu in Chat here's message box: the slash commands and skills Claude Code lists in its `init`
// (docs/dev/claude-stream-json.md section 18), and the commands Chat here handles itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { ClaudeChat, LiveChat } = require('../out/claudeChat');
const { commandsFromInit, loadReported, MAX_FOLDERS, normalizeReported, sameReported, slashMenu, storedNewest, storeReported } = require('../out/slashCommands');

const stream = (name) =>
  fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const events = stream('slash-commands.jsonl');
const inits = events.filter((e) => e.type === 'system' && e.subtype === 'init');

test('init lists the commands and skills by name; internal (__) and odd entries and repeats are skipped', () => {
  const r = commandsFromInit(inits[0]);
  assert.deepEqual(r.commands, ['demo-skill', 'hello-cmd', 'code-review', 'clear', 'compact', 'context', 'color', 'focus', 'model', 'demo-plugin:lint']);
  assert.deepEqual(r.skills, ['demo-skill', 'code-review', 'demo-plugin:lint']);
  assert.deepEqual(r.terminal, ['color', 'focus']);
});

test('an init with no list, or a list of another shape, gives none, and does not throw', () => {
  assert.equal(commandsFromInit(inits[1]), undefined, 'an older CLI: no slash_commands');
  assert.equal(commandsFromInit(inits[2]), undefined, 'slash_commands not an array');
  assert.equal(commandsFromInit({}), undefined);
  // skills and terminal_slash_commands of another shape count as empty.
  assert.deepEqual(commandsFromInit({ slash_commands: ['compact'], skills: { x: 1 }, terminal_slash_commands: 'color' }), { commands: ['compact'], skills: [], terminal: [] });
});

test('the live chat passes the list on with the init, and every other event as before', () => {
  const live = new LiveChat();
  const results = events.map((e) => live.apply(e));
  assert.deepEqual(results[0].init.commands, commandsFromInit(inits[0]));
  assert.equal(results[0].init.model, 'claude-haiku-test');
  assert.equal(results[4].init.commands, undefined);
  assert.equal(results[5].init.commands, undefined);
  assert.ok(results[3].turnEnd, 'the turn still ends');
});

test("the menu: Chat here's own commands first, then Claude Code's in its order, skills and terminal ones marked", () => {
  const menu = slashMenu('claude', commandsFromInit(inits[0]));
  assert.deepEqual(
    menu.map((c) => c.name),
    ['rc', 'remote-control', 'clear', 'reset', 'new', 'demo-skill', 'hello-cmd', 'code-review', 'compact', 'context', 'color', 'focus', 'model', 'demo-plugin:lint'],
    'clear only once (as Chat here handles it), and internal commands left out',
  );
  const by = Object.fromEntries(menu.map((c) => [c.name, c]));
  assert.equal(by.rc.kind, 'chat');
  assert.equal(by.clear.kind, 'chat');
  assert.match(by.clear.note, /Continue in new session/);
  assert.equal(by['demo-skill'].kind, 'skill');
  assert.equal(by['demo-plugin:lint'].kind, 'skill');
  assert.equal(by['hello-cmd'].kind, 'command');
  assert.equal(by.color.terminal, true);
  assert.match(by.color.note, /terminal/);
  assert.equal(by.compact.terminal, undefined);
});

test('with nothing reported yet the menu is Chat here’s own; a Copilot CLI session has none', () => {
  assert.deepEqual(slashMenu('claude').map((c) => c.name), ['rc', 'remote-control', 'clear', 'reset', 'new']);
  assert.deepEqual(slashMenu('copilot-cli', commandsFromInit(inits[0])), []);
  assert.deepEqual(slashMenu('vscode-chat'), []);
});

test('stored lists: by folder, newest first, at most MAX_FOLDERS, and anything malformed read as none', () => {
  const a = { commands: ['compact'], skills: [], terminal: [] };
  const b = { commands: ['context', 'demo-skill'], skills: ['demo-skill'], terminal: [] };
  let stored = storeReported(undefined, '/work/a', a);
  stored = storeReported(stored, '/work/b', b);
  assert.deepEqual(Object.keys(stored), ['/work/b', '/work/a']);
  assert.deepEqual(loadReported(stored, '/work/a'), a);
  stored = storeReported(stored, '/work/a', b);
  assert.deepEqual(Object.keys(stored), ['/work/a', '/work/b'], 'reported again: newest');
  assert.deepEqual(loadReported(stored, '/work/a'), b);
  for (let i = 0; i < MAX_FOLDERS + 5; i++) stored = storeReported(stored, `/work/p${i}`, a);
  assert.equal(Object.keys(stored).length, MAX_FOLDERS);
  assert.equal(loadReported(stored, '/work/b'), undefined, 'the oldest went');
  assert.equal(loadReported(undefined, '/work/a'), undefined);
  assert.equal(loadReported('junk', '/work/a'), undefined);
  assert.equal(loadReported({ '/work/a': { commands: 'compact' } }, '/work/a'), undefined);
  assert.equal(loadReported({}, 'constructor'), undefined);
  assert.deepEqual(Object.keys(storeReported({ '/x': 'junk', '/y': a }, '/z', a)), ['/z', '/y']);
  // Storing again is needed unless the folder is already newest with the same list.
  const two = storeReported(storeReported(undefined, '/work/a', a), '/work/b', b);
  assert.ok(storedNewest(two, '/work/b', b));
  assert.ok(!storedNewest(two, '/work/b', a), 'newest, but another list');
  assert.ok(!storedNewest(two, '/work/a', a), 'same list, but not newest');
  assert.ok(!storedNewest(undefined, '/work/a', a));
  assert.equal(normalizeReported(null), undefined);
  assert.ok(sameReported(a, { ...a }));
  assert.ok(!sameReported(a, b));
});

test('a chat hands each init’s list to onCommands', async () => {
  const spawns = [];
  const spawn = (exe, args) => {
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: () => true, end: () => setImmediate(() => child.emit('exit', 0, null)) });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    spawns.push({ args, child });
    return child;
  };
  const got = [];
  const chat = new ClaudeChat({
    sessionId: 'sess-slash-0001',
    mode: 'ask',
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn,
    onChange: () => {},
    onUnsent: () => {},
    log: () => {},
    onCommands: (c) => got.push(c),
  });
  chat.send('hi');
  await new Promise((r) => setImmediate(r));
  spawns[0].child.stdout.emit('data', Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, [commandsFromInit(inits[0])], 'only the init that has a list');
  await chat.stopNow(10);
});
