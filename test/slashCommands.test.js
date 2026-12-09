// The `/` menu in Chat here's message box: the slash commands and skills Claude Code lists in its `init`
// (docs/dev/claude-stream-json.md section 18), and the commands Chat here handles itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { ClaudeChat, LiveChat } = require('../out/claudeChat');
const {
  commandsFromInit,
  commandsFromInitialize,
  detailsFromInitialize,
  fallbackReported,
  storedKinds,
  loadReported,
  MAX_DESCRIPTION,
  MAX_FOLDERS,
  mcpDetailsFromCommandsChanged,
  normalizeReported,
  sameReported,
  slashMenu,
  storedNewest,
  storeReported,
  withDetails,
  withMcpPrompts,
} = require('../out/slashCommands');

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

// SA-142: the `initialize` reply's descriptions, argument hints and aliases (doc section 18).
const detailEvents = stream('slash-command-details.jsonl');
const initializeReply = detailEvents[0];
const detailInit = detailEvents.find((e) => e.type === 'system' && e.subtype === 'init');

test('initialize: each command’s description, argument hint and aliases; empty and odd fields and entries skipped', () => {
  const d = detailsFromInitialize(initializeReply.response.response);
  assert.deepEqual(d['hello-cmd'], { description: 'A synthetic command for the fixture. (project)', argumentHint: '<name>', builtin: false });
  assert.deepEqual(d['demo-skill'], { description: 'A synthetic skill for the fixture. (project)', builtin: false }, 'an empty argument hint is none');
  assert.deepEqual(d.clear.aliases, ['reset', 'new']);
  assert.equal(d.clear.builtin, true);
  assert.deepEqual(d['code-review'].aliases, ['review']);
  assert.ok(d['code-review'].description.length <= MAX_DESCRIPTION && d['code-review'].description.length > MAX_DESCRIPTION - 5, 'a long description is cut');
  assert.ok(d['code-review'].description.endsWith('…'));
  assert.equal(d.model.aliases, undefined, 'its own name, a number and a name with a space are not aliases');
  assert.equal(d['demo-plugin:lint'].description, 'A synthetic plugin skill, on two lines. (plugin)', 'one line, trimmed');
  // Fields of another type are dropped; what is left says only that it is not built in.
  assert.deepEqual(d['odd-fields'], { builtin: false });
  assert.equal(d['bad name'], undefined);
  assert.equal(Object.keys(d).length, 11);
  assert.equal(detailsFromInitialize(undefined), undefined);
  assert.equal(detailsFromInitialize({ commands: 'compact' }), undefined, 'another shape');
  assert.equal(detailsFromInitialize({ models: [] }), undefined, 'no command list');
  assert.deepEqual(detailsFromInitialize({ commands: [{ name: 'constructor' }, { name: 'compact', description: 'x', builtin: true }] }), {
    constructor: { builtin: false },
    compact: { description: 'x', builtin: true },
  });
  // Only `builtin: true` marks a built-in: another value counts as not marked.
  assert.deepEqual(detailsFromInitialize({ commands: [{ name: 'odd', builtin: 'yes' }] }), { odd: { builtin: false } });
});

test('mid-message (SA-194): skills, and commands the reply lists without builtin; not built-ins, MCP prompts, or unknowns', () => {
  const details = {
    ...detailsFromInitialize(initializeReply.response.response),
    ...detailsFromInitialize({ commands: [{ name: 'user-cmd', description: 'A synthetic user command' }, { name: 'demo-plugin:greet', description: '(demo-plugin) Greets' }, { name: 'mcp__docs__summarize', description: 'Summarize (MCP)' }] }),
  };
  const reported = withDetails(
    { commands: [...commandsFromInit(detailInit).commands, 'user-cmd', 'demo-plugin:greet', 'mcp__docs__summarize', 'no-detail'], skills: commandsFromInit(detailInit).skills, terminal: ['color', 'focus'] },
    details,
  );
  const mid = slashMenu('claude', reported).filter((c) => c.midMessage).map((c) => c.name);
  // code-review is a built-in skill: offered, as skills were before.
  assert.deepEqual(mid, ['demo-skill', 'hello-cmd', 'code-review', 'demo-plugin:lint', 'user-cmd', 'demo-plugin:greet']);
  const by = Object.fromEntries(slashMenu('claude', reported).map((c) => [c.name, c]));
  assert.equal(by['hello-cmd'].kind, 'command', 'still tagged a command');
  assert.equal(by.compact.midMessage, undefined);
  assert.equal(by.clear.midMessage, undefined, "Chat here's own row");
  // Through storage and back, builtin stays, and so does what the menu offers.
  const back = loadReported(JSON.parse(JSON.stringify(storeReported(undefined, '/work/demo', reported))), '/work/demo');
  assert.deepEqual(back, reported);
  assert.equal(back.details['hello-cmd'].builtin, false);
  assert.equal(back.details.compact.builtin, true);
  assert.deepEqual(slashMenu('claude', back).filter((c) => c.midMessage).map((c) => c.name), mid);
  // A list stored before SA-194: details without builtin. Skills only, as before.
  const old = { commands: ['demo-skill', 'hello-cmd', 'compact'], skills: ['demo-skill'], terminal: [], details: { 'demo-skill': { description: 'x (project)' }, 'hello-cmd': { description: 'y (project)', argumentHint: '<name>' }, compact: { description: 'z' } } };
  const oldMenu = slashMenu('claude', normalizeReported(old));
  assert.deepEqual(oldMenu.filter((c) => c.midMessage).map((c) => c.name), ['demo-skill']);
  assert.equal(normalizeReported(old).details['hello-cmd'].builtin, undefined);
  // So is a list with no details at all (before SA-142, an older CLI), and a stored builtin of another type is dropped.
  assert.deepEqual(slashMenu('claude', commandsFromInit(detailInit)).filter((c) => c.midMessage).map((c) => c.name), ['demo-skill', 'code-review', 'demo-plugin:lint']);
  assert.equal(normalizeReported({ commands: ['x'], skills: [], terminal: [], details: { x: { description: 'd', builtin: 'no' } } }).details.x.builtin, undefined);
});

test('the menu rows carry the description, argument hint and aliases; aliases Chat here handles itself are left out', () => {
  const reported = withDetails(commandsFromInit(detailInit), detailsFromInitialize(initializeReply.response.response));
  const menu = slashMenu('claude', reported);
  const by = Object.fromEntries(menu.map((c) => [c.name, c]));
  assert.deepEqual(menu.map((c) => c.name), ['rc', 'remote-control', 'clear', 'reset', 'new', 'demo-skill', 'hello-cmd', 'code-review', 'compact', 'context', 'color', 'focus', 'model', 'demo-plugin:lint']);
  assert.equal(by['hello-cmd'].description, 'A synthetic command for the fixture. (project)');
  assert.equal(by['hello-cmd'].argumentHint, '<name>');
  assert.deepEqual(by['code-review'].aliases, ['review']);
  assert.equal(by['code-review'].kind, 'skill');
  assert.equal(by.clear.kind, 'chat', 'still Chat here’s own row');
  assert.equal(by.clear.description, undefined);
  assert.equal(by.color.terminal, true);
  assert.match(by.color.note, /terminal/, 'the terminal note stays beside the description');
  assert.equal(by.color.description, 'Set the prompt bar color for this session');
  assert.equal(by.context.argumentHint, undefined);
  // A Claude Code alias that is one of Chat here's own names is not repeated.
  const own = slashMenu('claude', withDetails({ commands: ['restart'], skills: [], terminal: [] }, { restart: { aliases: ['new', 'again'] } }));
  assert.deepEqual(own.at(-1).aliases, ['again']);
  // With no details (an older CLI, a refused initialize), the rows are names only, as before.
  assert.deepEqual(slashMenu('claude', commandsFromInit(detailInit)).find((c) => c.name === 'hello-cmd'), { name: 'hello-cmd', kind: 'command' });
});

test('details only for listed names; stored with the list, read back the same, and lists stored without them still load', () => {
  const plain = commandsFromInit(detailInit);
  const details = detailsFromInitialize(initializeReply.response.response);
  const full = withDetails(plain, details);
  assert.equal(full.details['odd-fields'], undefined);
  assert.deepEqual(Object.keys(full.details), ['demo-skill', 'hello-cmd', 'code-review', 'clear', 'compact', 'context', 'color', 'focus', 'model', 'demo-plugin:lint']);
  assert.deepEqual(withDetails(plain, undefined), plain, 'no details: the list as it was');
  assert.equal('details' in withDetails(plain, {}), false);
  assert.equal(withDetails({ commands: ['hello-cmd'], skills: [], terminal: [] }, { other: { description: 'x' } }).details, undefined, 'none for unlisted names');
  // Through storage (JSON in globalState) and back: the same, so the next identical report stores nothing.
  const stored = JSON.parse(JSON.stringify(storeReported(undefined, '/work/demo', full)));
  assert.deepEqual(loadReported(stored, '/work/demo'), full);
  assert.ok(sameReported(loadReported(stored, '/work/demo'), full));
  assert.ok(storedNewest(stored, '/work/demo', full));
  assert.ok(!storedNewest(stored, '/work/demo', plain), 'details gone is a change');
  // A list stored by a build before SA-142 has no details: it loads as names only.
  const old = { '/work/old': { commands: ['compact', 'hello-cmd'], skills: [], terminal: [] } };
  assert.deepEqual(loadReported(old, '/work/old'), { commands: ['compact', 'hello-cmd'], skills: [], terminal: [] });
  // Details of another shape are dropped; the names stay.
  for (const bad of ['junk', [1, 2], 42, { 'hello-cmd': 'text' }, { 'hello-cmd': { description: 3 } }]) {
    assert.deepEqual(normalizeReported({ commands: ['hello-cmd'], skills: [], terminal: [], details: bad }), { commands: ['hello-cmd'], skills: [], terminal: [] }, JSON.stringify(bad));
  }
});

/** A ClaudeChat on a fake process; each spawn's `lines` has every line the chat wrote to its stdin, parsed. */
function fakeChat(extra = {}) {
  const spawns = [];
  const spawn = (exe, args) => {
    const child = new EventEmitter();
    const lines = [];
    child.stdin = Object.assign(new EventEmitter(), {
      write: (l) => {
        lines.push(JSON.parse(l));
        return true;
      },
      end: () => setImmediate(() => child.emit('exit', 0, null)),
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    spawns.push({ args, child, lines });
    return child;
  };
  const got = [];
  const unsent = [];
  const chat = new ClaudeChat({
    sessionId: 'sess-slash-0002',
    mode: 'ask',
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn,
    onChange: () => {},
    onUnsent: (t) => unsent.push(...t),
    log: () => {},
    onCommands: (c) => got.push(c),
    ...extra,
  });
  const emit = async (i, evs) => {
    spawns[i].child.stdout.emit('data', Buffer.from(evs.map((e) => JSON.stringify(e)).join('\n') + '\n'));
    await tick();
  };
  return { chat, spawns, got, unsent, emit };
}

const tick = () => new Promise((r) => setImmediate(r));
/** The fixture's reply, answering the request id the chat sent. */
const replyTo = (id, ev = initializeReply) => ({ ...ev, response: { ...ev.response, request_id: id } });

test('a chat sends initialize as the process starts, ahead of the message, and the init’s list carries its details', async () => {
  const { chat, spawns, got, emit } = fakeChat();
  chat.send('hi');
  await tick();
  const [first, second] = spawns[0].lines;
  assert.equal(first.type, 'control_request');
  assert.equal(first.request.subtype, 'initialize');
  assert.deepEqual(Object.keys(first.request), ['subtype'], 'nothing in it but the subtype');
  assert.equal(second.type, 'user', 'the message is not held back for the reply');
  await emit(0, [replyTo(first.request_id), ...detailEvents.slice(1, 4)]);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], withDetails(commandsFromInit(detailInit), detailsFromInitialize(initializeReply.response.response)));
  assert.equal(got[0].details['hello-cmd'].argumentHint, '<name>');
  // The next turn's init repeats the list: it still has the details.
  chat.send('again');
  await tick();
  await emit(0, detailEvents.slice(1, 4));
  assert.deepEqual(got[1], got[0]);
  await chat.stopNow(10);
});

test('a reply after the init sends the list again with details; a refused or odd reply leaves names only', async () => {
  {
    const { chat, spawns, got, emit } = fakeChat();
    chat.send('hi');
    await tick();
    const id = spawns[0].lines[0].request_id;
    await emit(0, [detailInit]);
    assert.deepEqual(got, [commandsFromInit(detailInit)], 'names only until the reply');
    await emit(0, [replyTo(id)]);
    assert.equal(got.length, 2);
    assert.equal(got[1].details.clear.aliases[0], 'reset');
    // A second copy of the reply is not the chat's any more: nothing more is sent.
    await emit(0, [replyTo(id)]);
    assert.equal(got.length, 2);
    await chat.stopNow(10);
  }
  {
    const { chat, spawns, got, emit } = fakeChat();
    chat.send('hi');
    await tick();
    const id = spawns[0].lines[0].request_id;
    await emit(0, [replyTo(id, detailEvents[4]), detailInit]);
    assert.deepEqual(got, [commandsFromInit(detailInit)], 'refused: names only');
    await chat.stopNow(10);
  }
  {
    const { chat, spawns, got, emit } = fakeChat();
    chat.send('hi');
    await tick();
    const id = spawns[0].lines[0].request_id;
    await emit(0, [{ type: 'control_response', response: { subtype: 'success', request_id: id, response: { models: [] } } }, detailInit]);
    assert.deepEqual(got, [commandsFromInit(detailInit)], 'no command list in the reply: names only');
    await chat.stopNow(10);
  }
});

test('no initialize without a menu to fill, and a process that dies after only that reply gives the message back', async () => {
  {
    const { chat, spawns } = fakeChat({ onCommands: undefined });
    chat.send('hi');
    await tick();
    assert.deepEqual(spawns[0].lines.map((l) => l.type), ['user']);
    await chat.stopNow(10);
  }
  {
    const { chat, spawns, unsent, emit } = fakeChat();
    chat.send('lost message');
    await tick();
    await emit(0, [replyTo(spawns[0].lines[0].request_id)]);
    spawns[0].child.emit('exit', 1, null);
    await tick();
    assert.deepEqual(unsent, ['lost message']);
  }
  {
    // A new process asks again, and the last one's details do not carry over to its init.
    const { chat, spawns, got, emit } = fakeChat();
    chat.send('hi');
    await tick();
    await emit(0, [replyTo(spawns[0].lines[0].request_id), ...detailEvents.slice(1, 4)]);
    spawns[0].child.emit('exit', 1, null);
    await tick();
    chat.send('again');
    await tick();
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1].lines[0].request.subtype, 'initialize');
    assert.notEqual(spawns[1].lines[0].request_id, spawns[0].lines[0].request_id);
    await emit(1, [detailInit]);
    assert.deepEqual(got.at(-1), commandsFromInit(detailInit), 'no reply yet from this process: names only');
    await chat.stopNow(10);
  }
});

// ---------- MCP prompts' descriptions from commands_changed (SA-399) ----------

const mcpEvents = stream('commands-changed-mcp-prompts.jsonl');
const mcpReply = mcpEvents[0];
const mcpChanged = mcpEvents.filter((e) => e.type === 'system' && e.subtype === 'commands_changed');
const mcpInit = mcpEvents.find((e) => e.type === 'system' && e.subtype === 'init');

test('commands_changed: each MCP prompt under its mcp__ name, the server part normalised, the prompt kept; the rest skipped', () => {
  const d = mcpDetailsFromCommandsChanged(mcpChanged[2]);
  const desc = (k) => d[k]?.description;
  assert.equal(desc('mcp__probe-dash_Under__plain'), 'Synthetic probe prompt plain', 'dash, underscore and case kept');
  assert.equal(desc('mcp__probe_dots__code.word'), 'Synthetic probe prompt code.word', 'a dot in the server becomes _, in the prompt it stays');
  assert.equal(desc('mcp__probe_dots__a__b'), 'Synthetic probe prompt a__b');
  assert.equal(desc('mcp__probe_dots__x:y'), 'Synthetic probe prompt x:y', 'by its mcp__ alias');
  assert.equal(desc('mcp__probe_dots_x__y'), undefined, 'an alias is sure: no split is guessed beside it');
  assert.equal(desc('mcp__probe_dots__Mixed'), 'Synthetic probe prompt Mixed');
  assert.equal(desc('mcp__pr_be__plain'), 'Synthetic probe prompt plain, non-ASCII server');
  assert.equal(desc('mcp__probe_spaced__plain'), 'Synthetic probe prompt plain, spaced server', 'listed under its mcp__ name');
  // A colon in the server name: every split is a candidate, and init's list picks the one that is real.
  assert.equal(desc('mcp__two_part__go'), 'Synthetic probe prompt go, colon in the server name');
  assert.equal(desc('mcp__two__part:go'), 'Synthetic probe prompt go, colon in the server name');
  assert.deepEqual(d['mcp__probe_dots__numeric'], { builtin: false }, 'a description of another type is dropped');
  assert.deepEqual(d['mcp__probe_dots__x:y'], { description: 'Synthetic probe prompt x:y', builtin: false }, 'its own name is no alias');
  // The initialize reply's commands, and entries that are no MCP prompt, give nothing.
  assert.ok(Object.keys(d).every((k) => k.startsWith('mcp__')), Object.keys(d).join(', '));
  assert.equal(Object.keys(d).length, 10);
  // Each event has the whole list so far: the first, one prompt.
  assert.deepEqual(Object.keys(mcpDetailsFromCommandsChanged(mcpChanged[0])), ['mcp__probe-dash_Under__plain']);
  // Entries that are not objects, have no name, have no `(MCP)` mark or no server part are skipped; the rest are read.
  assert.deepEqual(Object.keys(mcpDetailsFromCommandsChanged(mcpChanged[1])).sort(), [
    'mcp__probe-dash_Under__plain',
    'mcp__probe_dots__Mixed',
    'mcp__probe_dots__a__b',
    'mcp__probe_dots__code.word',
    'mcp__probe_dots__numeric',
    'mcp__probe_dots__x:y',
  ]);
  assert.equal(mcpDetailsFromCommandsChanged({ type: 'system', subtype: 'commands_changed' }), undefined, 'no commands array');
  assert.equal(mcpDetailsFromCommandsChanged({ commands: 'x' }), undefined);
  assert.deepEqual(mcpDetailsFromCommandsChanged({ commands: [] }), {});
});

test('commands_changed: a name two entries guess differently gets no description; a sure name wins over a guess', () => {
  // `a:b:c (MCP)` may be server `a` with prompt `b:c`, or server `a:b` (mcp__a_b) with prompt `c`; `a_b:c (MCP)` is
  // surely mcp__a_b__c. The guess that collides is dropped rather than shown with the wrong text.
  const d = mcpDetailsFromCommandsChanged({
    commands: [
      { name: 'a:b:c (MCP)', description: 'First' },
      { name: 'a_b:c (MCP)', description: 'Second' },
      { name: 'x:y (MCP)', description: 'Guessed' },
      { name: 'mcp__x__y', description: 'Sure' },
    ],
  });
  assert.equal(d['mcp__a__b:c'].description, 'First');
  assert.equal(d['mcp__a_b__c'], undefined);
  assert.equal(d['mcp__x__y'].description, 'Sure');
  // The same entry twice is no collision.
  assert.equal(mcpDetailsFromCommandsChanged({ commands: [{ name: 's:p (MCP)', description: 'D' }, { name: 's:p (MCP)', description: 'D' }] })['mcp__s__p'].description, 'D');
});

test('the live chat passes a commands_changed event’s MCP details on, and skips one without a list', () => {
  const live = new LiveChat();
  assert.deepEqual(live.apply(mcpChanged[0]), { changed: false, mcpDetails: mcpDetailsFromCommandsChanged(mcpChanged[0]) });
  assert.deepEqual(live.apply({ type: 'system', subtype: 'commands_changed', commands: { x: 1 } }), { changed: false });
});

test('a chat merges each commands_changed into the init’s list: MCP prompts get descriptions, nothing known is wiped', async () => {
  const menuOf = (r) => Object.fromEntries(slashMenu('claude', r).map((c) => [c.name, c]));
  {
    // As Claude Code sends them: the reply, one event per server that connects, then init.
    const { chat, spawns, got, emit } = fakeChat();
    chat.send('hi');
    await tick();
    await emit(0, [replyTo(spawns[0].lines[0].request_id, mcpReply), ...mcpChanged, mcpInit]);
    assert.equal(got.length, 1);
    const by = menuOf(got[0]);
    assert.equal(by['demo-cmd'].description, 'A synthetic command for the fixture. (project)', 'the reply’s details stay');
    assert.equal(by['mcp__probe-dash_Under__plain'].description, 'Synthetic probe prompt plain', 'from the first event');
    assert.equal(by['mcp__probe_dots__code.word'].description, 'Synthetic probe prompt code.word');
    assert.equal(by['mcp__pr_be__plain'].description, 'Synthetic probe prompt plain, non-ASCII server');
    assert.equal(by.mcp__two_part__go.description, 'Synthetic probe prompt go, colon in the server name');
    assert.equal(by['mcp__probe_dots__numeric'].description, undefined);
    assert.equal(by['mcp__probe-dash_Under__plain'].midMessage, undefined, 'still not offered mid-message');
    assert.equal(got[0].details['mcp__two__part:go'], undefined, 'a guess init does not list is not kept');
    // Through storage and back, the descriptions stay.
    assert.deepEqual(loadReported(JSON.parse(JSON.stringify(storeReported(undefined, '/work/demo', got[0]))), '/work/demo'), got[0]);
    await chat.stopNow(10);
  }
  {
    // A server slow to connect: its event after init sends the list again, and a later event keeps earlier prompts.
    const { chat, spawns, got, emit } = fakeChat();
    chat.send('hi');
    await tick();
    await emit(0, [replyTo(spawns[0].lines[0].request_id, mcpReply), mcpInit]);
    assert.equal(got.length, 1);
    assert.equal(menuOf(got[0])['mcp__probe-dash_Under__plain'].description, undefined);
    await emit(0, [mcpChanged[0]]);
    assert.equal(got.length, 2);
    assert.equal(menuOf(got[1])['mcp__probe-dash_Under__plain'].description, 'Synthetic probe prompt plain');
    assert.equal(menuOf(got[1])['demo-cmd'].description, 'A synthetic command for the fixture. (project)');
    await emit(0, [{ type: 'system', subtype: 'commands_changed', commands: [{ name: 'probe.dots:Mixed (MCP)', description: 'Later' }] }]);
    assert.equal(menuOf(got[2])['mcp__probe-dash_Under__plain'].description, 'Synthetic probe prompt plain', 'not wiped by a later event');
    assert.equal(menuOf(got[2])['mcp__probe_dots__Mixed'].description, 'Later');
    // An event with no list, or no MCP prompt, sends nothing.
    await emit(0, [{ type: 'system', subtype: 'commands_changed' }, { type: 'system', subtype: 'commands_changed', commands: [{ name: 'compact' }] }]);
    assert.equal(got.length, 3);
    await chat.stopNow(10);
  }
  {
    // The initialize reply after the event does not wipe the MCP details.
    const { chat, spawns, got, emit } = fakeChat();
    chat.send('hi');
    await tick();
    await emit(0, [mcpChanged[0], mcpInit, replyTo(spawns[0].lines[0].request_id, mcpReply)]);
    assert.equal(got.length, 2);
    assert.equal(menuOf(got[1])['mcp__probe-dash_Under__plain'].description, 'Synthetic probe prompt plain');
    assert.equal(menuOf(got[1])['demo-cmd'].description, 'A synthetic command for the fixture. (project)');
    await chat.stopNow(10);
  }
  {
    // A new process starts with none: the last one's MCP details do not carry over.
    const { chat, spawns, got, emit } = fakeChat();
    chat.send('hi');
    await tick();
    await emit(0, [mcpChanged[0], mcpInit]);
    spawns[0].child.emit('exit', 1, null);
    await tick();
    chat.send('again');
    await tick();
    await emit(1, [mcpInit]);
    assert.equal(menuOf(got.at(-1))['mcp__probe-dash_Under__plain'].description, undefined);
    await chat.stopNow(10);
  }
});

const slashEvents = stream('mcp-prompt-slash-name.jsonl');
const slashChanged = slashEvents.find((e) => e.type === 'system' && e.subtype === 'commands_changed');
const slashInit = slashEvents.find((e) => e.type === 'system' && e.subtype === 'init');

test('an MCP prompt whose name has a / is listed as Claude Code names it; no other name may hold one (SA-403)', () => {
  const r = commandsFromInit(slashInit);
  // A `/` in a name that is no mcp__ name, at its start, and whitespace in an mcp__ name still drop it.
  assert.deepEqual(r.commands, ['compact', 'mcp__probe_dots__slash/name', 'mcp__probe_dots__code.word']);
  const withMcp = withDetails(r, mcpDetailsFromCommandsChanged(slashChanged));
  const row = slashMenu('claude', withMcp).find((c) => c.name === 'mcp__probe_dots__slash/name');
  assert.equal(row.description, 'Synthetic probe prompt slash/name');
  assert.equal(row.kind, 'command');
  assert.equal(row.midMessage, undefined, 'an MCP prompt runs only at the start of a message');
  // Through storage and back, with a probe's list in between (which starts no MCP server), it stays.
  const stored = loadReported(JSON.parse(JSON.stringify(storeReported(undefined, '/work/demo', withMcp))), '/work/demo');
  assert.deepEqual(stored, withMcp);
  const probed = withMcpPrompts({ commands: ['compact'], skills: [], terminal: [] }, stored);
  assert.deepEqual(probed.commands, ['compact', 'mcp__probe_dots__slash/name', 'mcp__probe_dots__code.word']);
  assert.equal(probed.details['mcp__probe_dots__slash/name'].description, 'Synthetic probe prompt slash/name');
  // The same rule for every list a name comes in: aliases, initialize replies, and names past 80 characters.
  assert.deepEqual(detailsFromInitialize({ commands: [{ name: 'mcp__s__a/b', description: 'D', aliases: ['mcp__s__c/d', 'e/f'] }] }), {
    'mcp__s__a/b': { description: 'D', aliases: ['mcp__s__c/d'], builtin: false },
  });
  assert.deepEqual(commandsFromInit({ slash_commands: [`mcp__s__${'a/'.repeat(36)}`, `mcp__s__${'a/'.repeat(37)}`] }).commands, [`mcp__s__${'a/'.repeat(36)}`]);
});

// ---------- a folder with no list yet (SA-187) ----------

const probeReply = stream('commands-probe.jsonl').find((e) => e.type === 'control_response').response.response;

test('an initialize reply alone gives the list: every valid name in order, with details; kinds from what is known', () => {
  const r = commandsFromInitialize(probeReply, ['user-skill', 'PROBE-SKILL', 'demo-plugin:lint', 'not-listed'], ['color']);
  assert.deepEqual(r.commands, ['user-skill', 'probe-skill', 'probe-cmd', 'demo-plugin:lint', 'code-review', 'clear', 'compact', 'color']);
  // The reply does not say which are skills: those named as skills elsewhere are, matched without case.
  assert.deepEqual(r.skills, ['user-skill', 'probe-skill', 'demo-plugin:lint']);
  assert.deepEqual(r.terminal, ['color']);
  assert.deepEqual(r.details['probe-cmd'], { description: 'A synthetic command for the fixture. (project)', argumentHint: '<name>', builtin: false });
  assert.deepEqual(r.details['demo-plugin:lint'].aliases, ['lint']);
  // Stored and read back, it is the same list.
  assert.ok(sameReported(normalizeReported(JSON.parse(JSON.stringify(r))), r));
  // In the menu: Chat here's own first, a skill marked, and Chat here's /clear not repeated.
  const menu = slashMenu('claude', r);
  assert.deepEqual(menu.slice(0, 5).map((c) => c.name), ['rc', 'remote-control', 'clear', 'reset', 'new']);
  assert.equal(menu.filter((c) => c.name === 'clear').length, 1);
  assert.equal(menu.find((c) => c.name === 'probe-skill').kind, 'skill');
  assert.equal(menu.find((c) => c.name === 'probe-cmd').kind, 'command');
  // With nothing known, every name is a command.
  assert.deepEqual(commandsFromInitialize(probeReply).skills, []);
});

// ---------- skills claude.ai syncs (SA-319) ----------

const syncedReply = stream('synced-skills-probe.jsonl').find((e) => e.type === 'control_response').response.response;

test('an initialize reply marks the skills claude.ai syncs: an anthropic-skills: name or alias, in any case', () => {
  const r = commandsFromInitialize(syncedReply);
  assert.deepEqual(r.commands, [
    'team-notes',
    'Shout-Skill',
    'anthropic-skills:demo-writer',
    'demo-writer:demo-writer',
    'demo-plugin:fmt',
    'synced-plugin:sync-cmd',
    'odd-aliases',
    'clear',
  ]);
  // The bare name with the prefixed alias, and the prefixed name a collision leaves, are both skills. The plugin's
  // skill is not (only its folder says so), nor a plugin command, nor a synced plugin's command (same ending, no
  // prefix), nor a command with other aliases.
  assert.deepEqual(r.skills, ['team-notes', 'Shout-Skill', 'anthropic-skills:demo-writer']);
  assert.deepEqual(r.terminal, []);
  // In the menu, before any message.
  const menu = slashMenu('claude', r);
  assert.equal(menu.find((c) => c.name === 'team-notes').kind, 'skill');
  assert.equal(menu.find((c) => c.name === 'anthropic-skills:demo-writer').kind, 'skill');
  assert.equal(menu.find((c) => c.name === 'synced-plugin:sync-cmd').kind, 'command');
  assert.equal(menu.find((c) => c.name === 'demo-plugin:fmt').kind, 'command');
  // What else is known still counts, and a name is not marked twice.
  const known = commandsFromInitialize(syncedReply, ['demo-writer:demo-writer', 'TEAM-NOTES']);
  assert.deepEqual(known.skills, ['team-notes', 'Shout-Skill', 'anthropic-skills:demo-writer', 'demo-writer:demo-writer']);
  // Stored and read back, it is the same list.
  assert.ok(sameReported(normalizeReported(JSON.parse(JSON.stringify(r))), r));
});

// ---------- a synced skill renamed by the first turn's init (SA-321) ----------

const syncedInit = stream('synced-skills-init.jsonl').find((e) => e.type === 'system' && e.subtype === 'init');

test("a turn's init names a synced skill anthropic-skills:<name>: it keeps the reply's details, the bare name as an alias", () => {
  const r = withDetails(commandsFromInit(syncedInit), detailsFromInitialize(syncedReply));
  // The reply listed these under the bare name, with the prefixed one as an alias (one in another case).
  assert.deepEqual(r.details['anthropic-skills:team-notes'], { description: 'A synthetic skill claude.ai syncs.', aliases: ['team-notes'], builtin: false });
  assert.deepEqual(r.details['anthropic-skills:Shout-Skill'], { description: 'A synthetic synced skill with an alias in another case.', aliases: ['Shout-Skill'], builtin: false });
  // Listed under the same name in both: its own details, as before.
  assert.deepEqual(r.details['anthropic-skills:demo-writer'], { description: 'A synthetic synced skill whose bare name collides.', aliases: ['demo-writer'], builtin: false });
  assert.equal(r.details['clear'].description, 'Start a new session with empty context');
  assert.equal(r.details['compact'], undefined, 'not in the reply');
  // In the menu: a skill with its description, offered mid-message, found by its bare name.
  const menu = slashMenu('claude', r);
  const row = menu.find((c) => c.name === 'anthropic-skills:team-notes');
  assert.equal(row.kind, 'skill');
  assert.equal(row.description, 'A synthetic skill claude.ai syncs.');
  assert.deepEqual(row.aliases, ['team-notes']);
  assert.equal(row.midMessage, true);
  // Stored and read back, it is the same list.
  assert.ok(sameReported(normalizeReported(JSON.parse(JSON.stringify(r))), r));
});

test('an init name the reply has only as an alias gets that entry\'s details, in either direction, unless it is unclear whose', () => {
  const details = detailsFromInitialize({
    commands: [
      { name: 'anthropic-skills:notes', description: 'Prefixed in the reply', aliases: ['notes'] },
      { name: 'plain', description: 'Bare in the reply', argumentHint: '<x>', aliases: ['anthropic-skills:plain', 'pl'] },
      { name: 'a:twice', description: 'One', aliases: ['twice'] },
      { name: 'b:twice', description: 'Two', aliases: ['twice'] },
      { name: 'clear', description: 'Clear', aliases: ['reset'], builtin: true },
    ],
  });
  const r = withDetails({ commands: ['notes', 'anthropic-skills:plain', 'twice', 'clear', 'reset'], skills: ['notes', 'anthropic-skills:plain'], terminal: [] }, details);
  // The other direction: the reply's name is prefixed, init's is bare.
  assert.deepEqual(r.details.notes, { description: 'Prefixed in the reply', aliases: ['anthropic-skills:notes'], builtin: false });
  // The entry's name comes first among the aliases, and the init name is not its own alias.
  assert.deepEqual(r.details['anthropic-skills:plain'], { description: 'Bare in the reply', argumentHint: '<x>', aliases: ['plain', 'pl'], builtin: false });
  // Two entries have the alias: nothing, rather than the wrong one.
  assert.equal(r.details.twice, undefined);
  // The entry is listed itself: the alias is a name of its own, and takes nothing.
  assert.equal(r.details.reset, undefined);
  assert.equal(r.details.clear.description, 'Clear');
  // Without details, nothing changes.
  assert.deepEqual(withDetails({ commands: ['notes'], skills: [], terminal: [] }, undefined), { commands: ['notes'], skills: [], terminal: [] });
});

test('an initialize reply with an odd synced-skill entry still lists the rest', () => {
  const r = commandsFromInitialize({
    commands: [
      { name: 'ok-skill', aliases: ['anthropic-skills:ok-skill'] },
      { name: 42, aliases: ['anthropic-skills:x'] },
      { name: 'string-aliases', aliases: 'anthropic-skills:string-aliases' },
      null,
      { name: 'plain' },
    ],
  });
  assert.deepEqual(r.commands, ['ok-skill', 'string-aliases', 'plain']);
  assert.deepEqual(r.skills, ['ok-skill']);
});

test('an initialize reply without a commands list gives none', () => {
  assert.equal(commandsFromInitialize(undefined), undefined);
  assert.equal(commandsFromInitialize({ commands: 'x' }), undefined);
  assert.equal(commandsFromInitialize({}), undefined);
  assert.deepEqual(commandsFromInitialize({ commands: [] }), { commands: [], skills: [], terminal: [] });
});

test("the fallback is the newest stored list of any folder, without that folder's own names", () => {
  const theirs = commandsFromInitialize(probeReply, ['user-skill', 'probe-skill'], ['color']);
  const older = { commands: ['older-cmd'], skills: [], terminal: [] };
  const stored = storeReported(storeReported({}, '/older', older), '/theirs', theirs);
  const r = fallbackReported(stored);
  // `(project)` names are the other folder's own: left out. Built-ins, the user's skills and plugins stay.
  assert.deepEqual(r.commands, ['user-skill', 'demo-plugin:lint', 'code-review', 'clear', 'compact', 'color']);
  assert.deepEqual(r.skills, ['user-skill']);
  assert.deepEqual(r.terminal, ['color']);
  assert.ok(!r.details['probe-cmd']);
  // A list stored without details (before SA-142) keeps every name: nothing says which are the folder's.
  assert.deepEqual(fallbackReported({ '/a': { commands: ['x', 'y'], skills: ['x'], terminal: [] } }), { commands: ['x', 'y'], skills: ['x'], terminal: [] });
  // An entry of another shape is passed over; nothing stored gives none.
  assert.deepEqual(fallbackReported({ '/bad': { commands: 'no' }, '/older': older }).commands, ['older-cmd']);
  assert.equal(fallbackReported(undefined), undefined);
  assert.equal(fallbackReported({}), undefined);
  assert.equal(fallbackReported('text'), undefined);
});

// ---------- a stored list checked by a probe (SA-193) ----------

test("a probe's list keeps the MCP prompts of the list it replaces, where they were, with what was said of them", () => {
  const probed = commandsFromInitialize(probeReply, ['user-skill', 'probe-skill'], ['color']);
  // A chat's list: the same, with two MCP prompts (one after probe-cmd, one first) and an old skill the probe lacks.
  const commands = [...probed.commands];
  commands.splice(commands.indexOf('probe-cmd') + 1, 0, 'mcp__docs__summarize');
  const kept = withDetails(
    { commands: ['mcp__Docs__Lookup', ...commands, 'gone-skill'], skills: [...probed.skills, 'gone-skill'], terminal: probed.terminal },
    { ...probed.details, mcp__docs__summarize: { description: 'Summarize a synthetic doc (MCP)', argumentHint: '<doc>' }, 'gone-skill': { description: 'Removed. (project)' } },
  );
  const r = withMcpPrompts(probed, kept);
  // The prompts are back where they were; a name that is not an MCP prompt and the probe lacks stays gone.
  assert.deepEqual(r.commands, ['mcp__Docs__Lookup', ...commands]);
  assert.deepEqual(r.skills, probed.skills);
  assert.deepEqual(r.details.mcp__docs__summarize, { description: 'Summarize a synthetic doc (MCP)', argumentHint: '<doc>' });
  assert.deepEqual(slashMenu('claude', r).find((c) => c.name === 'mcp__docs__summarize').kind, 'command');
  // An unchanged folder gets back exactly the list it had, stored and read back too, so nothing is sent.
  const unchanged = withMcpPrompts(probed, normalizeReported(JSON.parse(JSON.stringify(r))));
  assert.ok(sameReported(unchanged, r));
  // A probe that lists a prompt itself (another CLI) is not doubled; with nothing to keep, the probe's list is as it was.
  assert.equal(withMcpPrompts(kept, kept), kept);
  assert.deepEqual(withMcpPrompts({ commands: ['MCP__S__P'], skills: [], terminal: [] }, { commands: ['mcp__s__p'], skills: [], terminal: [] }).commands, ['MCP__S__P']);
  assert.equal(withMcpPrompts(probed, undefined), probed);
  assert.equal(withMcpPrompts(probed, { commands: ['other'], skills: [], terminal: [] }), probed);
  // Nothing the probe lists before them: the prompts go first.
  assert.deepEqual(withMcpPrompts({ commands: ['new'], skills: [], terminal: [] }, { commands: ['old', 'mcp__s__p'], skills: [], terminal: [] }).commands, ['mcp__s__p', 'new']);
});

test('the kinds known from every stored list', () => {
  const stored = { '/a': { commands: ['s1', 'c1', 't1'], skills: ['s1'], terminal: ['t1'] }, '/b': { commands: ['s2'], skills: ['s2'], terminal: [] }, '/bad': 5 };
  assert.deepEqual(storedKinds(stored), { skills: ['s1', 's2'], terminal: ['t1'] });
  assert.deepEqual(storedKinds(undefined), { skills: [], terminal: [] });
});
