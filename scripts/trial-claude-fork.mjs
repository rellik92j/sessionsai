// Trial driver for forking a Claude Code session (SA-734): `--resume <id> --fork-session`, with Chat here's own flags.
// The findings are in docs/dev/claude-fork.md. Not part of the extension: it is not bundled, not tested, not packaged.
//
//   node scripts/trial-claude-fork.mjs --dir <scratch-dir> [--real] <case>...
//
// Cases: flags, points, picked, compact, midturn, rewind, tasks, schedule, plan, failures, model, window, kill, endings, origin (run in the
// order given). `kill` drives Chat here's own code (out/, so `npm run compile` first): it kills a fork's process at one moment
// after another, sends again, and checks that there is one fork with the message in it once. `endings`
// (out/ too) ends turns in unusual ways and says whether src/forkStart.ts takes them for running.
//
// By default no model is reached. The CLI talks to a small server in this script (`ANTHROPIC_BASE_URL`, a made-up key),
// and keeps its logs under <scratch-dir>/config (`CLAUDE_CONFIG_DIR`), so ~/.claude is not touched. The server answers
// "ok", or what the last prompt says after `#do`: a JSON list of steps, each `{ text?, tools?: [{ name, input }], slow?, tokens? }`
// (`slow`: ms between words; `tokens`: the input it reports, so that a high one brings an automatic compaction). It keeps each request, which shows exactly what a fork sends of the original.
//
// `--real` uses the signed-in account and ~/.claude, on Haiku. Only `origin` takes it, since the CLI writes its
// `derived-from` records only there: 5 short turns. It prints the ids of the sessions it made; delete them yourself.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const dirAt = argv.indexOf('--dir');
const real = argv.includes('--real');
const picked = argv.filter((a, i) => !a.startsWith('--') && i !== dirAt + 1);
if (dirAt < 0 || !argv[dirAt + 1] || !picked.length || (real && picked.some((c) => c !== 'origin'))) {
  console.error('usage: node scripts/trial-claude-fork.mjs --dir <scratch-dir> [--real] <case>...   (--real: origin only)');
  process.exit(2);
}
const ROOT = resolve(argv[dirAt + 1]).replace(/^[a-z]:/, (d) => d.toUpperCase());
const CONFIG = real ? join(homedir(), '.claude') : join(ROOT, 'config');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Reading logs and requests

const logOf = (id) => {
  const projects = join(CONFIG, 'projects');
  return existsSync(projects) ? readdirSync(projects).map((d) => join(projects, d, `${id}.jsonl`)).find(existsSync) : undefined;
};
const records = (id) => readFileSync(logOf(id), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const snapshot = (id) => readFileSync(logOf(id));
/** What became of a log's bytes: an original at work goes on writing its own. */
const kept = (id, before) => {
  const now = snapshot(id);
  if (now.equals(before)) return 'unchanged';
  return now.subarray(0, before.length).equals(before) ? `only added to, ${now.length - before.length} bytes` : 'CHANGED';
};
const blockText = (b) => {
  if (b.type === 'text') return b.text;
  if (b.type === 'tool_use') return `<<use ${b.name}>>`;
  if (b.type === 'tool_result') return `<<result ${typeof b.content === 'string' ? b.content : JSON.stringify(b.content)}>>`;
  return `<<${b.type}>>`;
};
const textOf = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).map(blockText).join('\n'));
const plain = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/#do .*/g, '').replace(/\s+/g, ' ').trim();
/** What a request carries of the conversation, a line per message. */
const history = (request) => request.body.messages.filter((m) => m.role !== 'system').map((m) => `     ${m.role}: ${plain(textOf(m)).slice(0, 200)}`).join('\n');
/** The record of the prompt that starts with `text`: a user record, or the attachment of a line sent mid-turn. */
const promptRecord = (id, text) =>
  records(id).find((r) => (r.type === 'user' && r.message && textOf(r.message).startsWith(text)) || (r.attachment?.type === 'queued_command' && textOf({ content: r.attachment.prompt }).startsWith(text)));
const derived = (id) => records(id).filter((r) => r.type === 'derived-from').map((r) => r.sessions.map((s) => `${s.via}:${s.id.slice(0, 8)}`).join(', '));
const sideFolder = (id) => {
  const dir = join(dirname(logOf(id)), id);
  return existsSync(dir) ? readdirSync(dir, { recursive: true }).join(', ') : 'none';
};
const lastResult = (request) => plain(request.body.messages.filter((m) => m.role === 'user').map(textOf).filter((t) => t.includes('<<result')).at(-1) ?? '').slice(0, 260);

// ---- The stand-in for the API

const requests = [];
async function serve(req, res, data) {
  if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
    res.writeHead(req.url.includes('count_tokens') ? 200 : 404, { 'content-type': 'application/json' });
    return res.end('{"input_tokens":1000}');
  }
  const body = JSON.parse(data);
  // The last prompt decides: its steps, one per reply since it, and "ok" once they are done or when it has none.
  let at = -1;
  let steps = [];
  body.messages.forEach((m, i) => {
    if (m.role !== 'user') return;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    const hit = [...text.matchAll(/#do (\[.*\])/g)].at(-1);
    if (hit) [at, steps] = [i, JSON.parse(hit[1])];
    else if (plain(text) && !blocks.some((b) => b.type === 'tool_result')) [at, steps] = [i, []];
  });
  const step = steps[body.messages.slice(at + 1).filter((m) => m.role === 'assistant').length] ?? { text: 'ok' };
  requests.push({ session: req.headers['x-claude-code-session-id'], body });
  const id = () => randomUUID().replaceAll('-', '').slice(0, 24);
  const content = [
    ...(step.text !== undefined || !step.tools ? [{ type: 'text', text: step.text ?? 'ok' }] : []),
    ...(step.tools ?? []).map((t) => ({ type: 'tool_use', id: `toolu_${id()}`, ...t })),
  ];
  const usage = { input_tokens: step.tokens ?? 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000, output_tokens: 5 };
  const message = { id: `msg_${id()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage };
  const stop_reason = step.tools ? 'tool_use' : 'end_turn';
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...message, content, stop_reason }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, rest) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`);
  send('message_start', { message });
  for (const [index, block] of content.entries()) {
    if (block.type === 'text') {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      for (const text of block.text.split(/(?<= )/)) {
        send('content_block_delta', { index, delta: { type: 'text_delta', text } });
        if (step.slow) await sleep(step.slow);
      }
    } else {
      send('content_block_start', { index, content_block: { ...block, input: {} } });
      send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    }
    send('content_block_stop', { index });
  }
  send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } });
  send('message_stop', {});
  res.end();
}
const server = createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => serve(req, res, data));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${server.address().port}`;

// ---- One Claude Code process, started as Chat here starts it

let cwd;
const running = new Set();
class Chat {
  /** `mode` and `model` null leave their flag out. `extra` holds what a fork adds. */
  constructor({ resume, mode = 'acceptEdits', model = 'haiku', extra = [], hooks = false, folder = cwd, api = API } = {}) {
    // The flags of chatArgs (src/claudeChat.ts), in its order.
    this.args = [
      '-p', ...(resume ? ['--resume', resume] : []), '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--include-partial-messages', '--verbose', '--replay-user-messages', '--include-hook-events', '--permission-prompt-tool', 'stdio',
      ...(mode ? ['--permission-mode', mode] : []), ...(model ? ['--model', model] : []), ...extra,
      ...(real ? [] : ['--setting-sources', 'project', '--strict-mcp-config', ...(hooks ? [] : ['--settings', '{"disableAllHooks":true}'])]),
    ];
    // Nothing of the session this script may run in: a child of one names it in its `derived-from` record.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k)));
    env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = '1';
    if (!real) Object.assign(env, { ANTHROPIC_BASE_URL: api, ANTHROPIC_API_KEY: 'made-up', CLAUDE_CONFIG_DIR: CONFIG, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
    this.events = [];
    this.stderr = '';
    this.asked = 0;
    this.started = Date.now();
    this.child = spawn('claude', this.args, { cwd: folder, env, windowsHide: true });
    running.add(this.child);
    let buffer = '';
    this.child.stdout.on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      lines.filter((l) => l.trim()).forEach((l) => this.take(JSON.parse(l)));
    });
    this.child.stderr.on('data', (c) => (this.stderr += c));
    this.child.stdin.on('error', () => {});
    this.exited = new Promise((r) => this.child.on('exit', (code) => {
      running.delete(this.child);
      this.code = code;
      r(code);
    }));
  }
  take(event) {
    this.events.push({ ...event, at: Date.now() - this.started });
    if (event.type === 'control_request' && event.request?.subtype === 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { behavior: 'allow', updatedInput: event.request.input } } });
    }
  }
  write(line) {
    this.child.stdin.write(JSON.stringify(line) + '\n');
  }
  /** `text`: a string, or content blocks. */
  say(text) {
    this.said = Date.now() - this.started;
    this.write({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' });
  }
  /** The first event from `from` on that `test` takes; undefined when none came in time or the process is gone. */
  async wait(test, ms = 60_000, from = 0) {
    for (const end = Date.now() + ms; ; await sleep(25)) {
      const hit = this.events.slice(from).find(test);
      if (hit || Date.now() > end || this.code !== undefined) return hit;
    }
  }
  turn(text, ms) {
    const from = this.events.length;
    this.say(text);
    return this.wait((e) => e.type === 'result', ms, from);
  }
  async ask(request) {
    const request_id = `r${++this.asked}`;
    this.write({ type: 'control_request', request_id, request });
    const reply = await this.wait((e) => e.type === 'control_response' && e.response.request_id === request_id);
    return reply?.response.response ?? reply?.response;
  }
  /** Until the running turn has called a tool with `text` in it. */
  async calling(text) {
    await this.wait((e) => e.type === 'assistant' && e.at >= this.said && JSON.stringify(e.message.content).includes(text));
    await sleep(800);
  }
  turnEnd() {
    return this.wait((e) => e.type === 'result' && e.at > this.said);
  }
  end() {
    this.child.stdin.end();
    return this.exited;
  }
  get init() {
    return this.events.find((e) => e.subtype === 'init');
  }
  /** The session of the latest event: `/clear` moves a process to a new one. */
  get id() {
    return this.events.filter((e) => e.session_id).at(-1)?.session_id;
  }
}

const doing = (...steps) => `#do ${JSON.stringify([...steps, { text: 'done' }])}`;
const use = (name, input) => ({ tools: [{ name, input }] });
const load = (names) => use('ToolSearch', { query: `select:${names}`, max_results: 5 });
const FORK = '--fork-session';
const say = (label, ...rest) => console.log(`\n-- ${label}:`, ...rest);

/** Forks `source` with one plain turn, and prints what that turn's request carried. */
async function fork(label, source, extra = [], options = {}) {
  const [before, from] = [snapshot(source), requests.length];
  const chat = new Chat({ resume: source, extra: [FORK, ...extra], ...options });
  const result = await chat.turn('NEW');
  await chat.end();
  const request = requests.slice(from).find((r) => r.session === chat.init?.session_id);
  say(label, result?.subtype ?? `exit ${chat.code}`, result?.errors ?? '', chat.init ? '' : chat.stderr.trim(), `| original ${kept(source, before)}`);
  if (request) console.log(history(request));
  return chat;
}
const at = (id) => ['--resume-session-at', id];

// ---- The cases

const cases = {
  async flags() {
    for (const n of ['probe', 'other']) writeFileSync(join(cwd, '.claude/agents', `${n}.md`), `---\nname: ${n}\ndescription: a test agent\n---\nYou are the ${n.toUpperCase()}-AGENT.\n`);
    const a = new Chat({ mode: 'plan', model: 'sonnet', extra: ['--effort', 'low', '--name', 'Original', '--agent', 'probe'] });
    await a.turn('P1');
    await a.end();
    const id = randomUUID();
    const idle = new Chat({ resume: a.id, extra: [FORK, '--session-id', id] });
    await sleep(5000);
    say('5 s with no message', idle.events.map((e) => `${e.type}/${e.subtype} at ${e.at} ms`), 'log:', !!logOf(id));
    await idle.end();
    for (const [label, options] of [
      ['every flag', { extra: [FORK, '--session-id', id, '--name', 'Fork: Original'] }],
      ['no flag but the fork', { mode: null, model: null, extra: [FORK] }],
      ['another agent', { mode: null, model: null, extra: [FORK, '--agent', 'other'] }],
      ['a session id already used', { extra: [FORK, '--session-id', id] }],
      ['the id of the original', { extra: [FORK, '--session-id', a.id] }],
    ]) {
      const [before, from] = [snapshot(a.id), requests.length];
      const c = new Chat({ resume: a.id, ...options });
      await c.turn('NEW');
      await c.end();
      const system = JSON.stringify(requests.slice(from).at(-1)?.body.system ?? '');
      say(label, c.init ? `init ${c.init.at - c.said} ms after the message, ${c.init.model}, ${c.init.permissionMode}` : `exit ${c.code} ${c.stderr.trim()}`);
      if (c.init) {
        console.log('   agent', /(PROBE|OTHER)-AGENT/.exec(system)?.[0], '| effort', requests.at(-1).body.output_config?.effort, '| title', records(c.id).filter((r) => r.type === 'custom-title').at(-1)?.customTitle);
      }
      console.log('   id as asked', c.id === id, '| original', kept(a.id, before));
    }
  },

  async points() {
    writeFileSync(join(cwd, '.claude/commands/say.md'), 'Say $ARGUMENTS.\n');
    const a = new Chat();
    await a.turn('P1 apple');
    a.say(`P2 wait ${doing(use('Bash', { command: 'node wait.js 4000' }))}`);
    await a.calling('wait.js');
    a.say('Q1 cherry');
    a.say('Q2 damson');
    await a.turnEnd();
    await a.turn('/say hello');
    await a.turn('/context');
    await a.turn('P3 last');
    const seen = promptRecord(a.id, 'P3').uuid;
    const point = (text) => promptRecord(a.id, text).parentUuid;
    for (const text of ['P2', 'Q1', 'Q2', '<command-message>say', 'P3']) await fork(`just before ${text}`, a.id, at(point(text)));
    await fork("a mid-turn line's source_uuid", a.id, at(promptRecord(a.id, 'Q1').attachment.source_uuid));
    const cut = records(a.id).filter((r) => r.type === 'assistant').at(-1).uuid;
    await a.ask({ subtype: 'rewind_conversation', target_message_uuid: seen, last_seen_user_message_uuid: seen });
    await a.turn('P4 after a rewind');
    await a.end();
    await fork('rewound, whole', a.id);
    await fork('rewound, at a cut reply', a.id, at(cut));
  },

  /** What Fork from here (SA-739) meets: a point that an automatic compaction kept, images, and a rewind after the pick. */
  async picked() {
    // Haiku 5.5 has a window of 1M.
    const full = 990_000;
    const auto = (id) => {
      const all = records(id);
      return all.filter((r) => r.subtype === 'compact_boundary').map((b) => ({ trigger: b.compactMetadata.trigger, kept: b.compactMetadata.preservedMessages?.uuids.map((u) => all.find((r) => r.uuid === u)).map((r) => `${r?.attachment?.type ?? r?.type}${r?.message ? ` ${plain(textOf(r.message)).slice(0, 20)}` : ''}`) }));
    };
    const before = (id, text) => at(promptRecord(id, text).parentUuid);

    const a = new Chat();
    await a.turn('P1 apple');
    await a.turn(`P2 banana ${doing({ text: 'full', tokens: full }).replace(',{"text":"done"}', '')}`);
    await a.turn('P3 cherry');
    await a.turn('P4 damson');
    await a.end();
    say('compacted by itself right after P3', JSON.stringify(auto(a.id)));
    for (const text of ['P2', 'P3', 'P4']) await fork(`just before ${text}`, a.id, before(a.id, text));

    const b = new Chat();
    await b.turn('P1 apple');
    b.say(`P2 wait ${doing({ ...use('Bash', { command: 'node wait.js 4000' }), tokens: full })}`);
    await b.calling('wait.js');
    b.say('Q1 cherry');
    await b.turnEnd();
    await b.turn('P3 last');
    await b.end();
    say('compacted by itself in a turn, with a line sent in it', JSON.stringify(auto(b.id)));
    for (const text of ['P2', 'Q1', 'P3']) await fork(`just before ${text}`, b.id, before(b.id, text));

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const c = new Chat();
    await c.turn('P1 apple');
    await c.turn([{ type: 'text', text: 'P2 look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }]);
    await c.turn('P3 last');
    await c.end();
    say('images');
    for (const text of ['P2', 'P3']) await fork(`just before ${text}`, c.id, before(c.id, text));
    const pictures = requests.at(-1).body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((x) => x.type === 'image');
    say('the image, in the fork after it', pictures.length, 'whole', pictures[0]?.source.data === png);

    const d = new Chat();
    for (const text of ['P1 apple', 'P2 banana', 'P3 cherry']) await d.turn(text);
    const [p2, p3] = ['P2', 'P3'].map((text) => promptRecord(d.id, text));
    say('rewound to P2', JSON.stringify(await d.ask({ subtype: 'rewind_conversation', target_message_uuid: p2.uuid, last_seen_user_message_uuid: p3.uuid })));
    await fork('just before P2, which was rewound to', d.id, at(p2.parentUuid));
    await fork('just before P3, which was cut', d.id, at(p3.parentUuid));
    await d.turn('P4 after it');
    await d.end();
    await fork('just before P2, with a turn since', d.id, at(p2.parentUuid));
  },

  async compact() {
    const a = new Chat();
    for (const text of ['P1 apple', 'P2 banana', '/compact', 'P3 cherry', '/compact', 'P4 damson']) await a.turn(text);
    await a.end();
    await fork('compacted twice, whole', a.id);
    for (const text of ['P2', 'P3', 'P4']) await fork(`just before ${text}`, a.id, at(promptRecord(a.id, text).parentUuid));
  },

  async midturn() {
    const a = new Chat();
    await a.turn('P1 apple');
    a.say(`P2 wait ${doing(use('Bash', { command: 'node wait.js 9000' }))}`);
    await a.calling('wait.js');
    await fork('during a tool call, whole', a.id);
    await fork('during a tool call, without the running turn', a.id, at(promptRecord(a.id, 'P2').parentUuid));
    await a.turnEnd();
    a.say(`P3 long ${doing({ text: 'word '.repeat(50), slow: 120 })}`);
    await a.wait((e) => e.type === 'stream_event' && e.at > a.said);
    await fork('during a reply, whole', a.id);
    await a.turnEnd();
    await a.turn('P4 go on');
    say('the original after it all', '\n' + history(requests.at(-1)));
    await a.end();
  },

  async rewind() {
    const file = (name) => join(cwd, name);
    const files = () => ['notes.txt', 'later.txt', 'fork.txt'].map((f) => `${f}: ${existsSync(file(f)) ? readFileSync(file(f), 'utf8') : 'none'}`).join(', ');
    const edit = (from, to) => ({ name: 'Edit', input: { file_path: file('notes.txt'), old_string: from, new_string: to } });
    const a = new Chat();
    await a.turn(`P1 ${doing(use('Write', { file_path: file('notes.txt'), content: 'one' }))}`);
    await a.turn(`P2 ${doing({ tools: [edit('one', 'two')] })}`);
    const f = new Chat({ resume: a.id, extra: [FORK] });
    await f.turn(`F1 ${doing(use('Write', { file_path: file('fork.txt'), content: 'f' }))}`);
    await a.turn(`P3 ${doing({ tools: [edit('two', 'three')] }, use('Write', { file_path: file('later.txt'), content: 'l' }))}`);
    await a.end();
    say('files', files());
    const names = (reply) => reply?.filesChanged?.map((p) => p.split(/[\\/]/).at(-1)) ?? reply;
    for (const p of ['P1', 'P2', 'F1']) say(`in the fork, a dry run to ${p}`, names(await f.ask({ subtype: 'rewind_files', user_message_id: promptRecord(f.id, p).uuid, dry_run: true })));
    await f.ask({ subtype: 'rewind_files', user_message_id: promptRecord(f.id, 'P2').uuid });
    say('files after the fork rewinds to P2', files());
    const talk = await f.ask({ subtype: 'rewind_conversation', target_message_uuid: promptRecord(f.id, 'P2').uuid, last_seen_user_message_uuid: promptRecord(f.id, 'F1').uuid });
    await f.turn('F2');
    say('the conversation to P2', talk.rewound, '\n' + history(requests.at(-1)));
    await f.end();
  },

  async tasks() {
    const agent = (background, prompt) => ({ name: 'Agent', input: { description: background ? 'background' : 'foreground', prompt, subagent_type: 'general-purpose', run_in_background: background } });
    const a = new Chat();
    await a.turn(`P1 ${doing({ tools: [agent(false, 'Report.')] })}`);
    await a.turn(`P2 ${doing({ tools: [{ name: 'Bash', input: { command: 'node wait.js 20000', run_in_background: true } }, agent(true, `Wait. ${doing(use('Bash', { command: 'node wait.js 15000' }))}`)] })}`);
    const agentId = /"agentId":"([^"]+)"/.exec(JSON.stringify(records(a.id)))[1];
    const from = requests.length;
    const f = new Chat({ resume: a.id, extra: [FORK] });
    await sleep(4000);
    say('a fork with no message yet', f.events.map((e) => `${e.type}/${e.subtype} ${e.reason ?? ''} ${e.summary ?? ''}`), 'requests', requests.length - from, 'log', !!logOf(f.id));
    await f.turn(`F1 ${doing(use('SendMessage', { to: agentId, message: 'More.', summary: 'more' }))}`);
    say("a message to the original's subagent", lastResult(requests.filter((r) => r.session === f.id).at(-1)));
    say('beside the logs', 'original', sideFolder(a.id), '| fork', sideFolder(f.id));
    await f.end();
    const own = await a.wait((e) => e.subtype === 'task_notification' && e.status === 'completed' && /background|wait\.js/.test(JSON.stringify(e)), 40_000);
    say("the original's own work went on", !!own);
    await sleep(6000);
    await a.end();
  },

  async schedule() {
    const list = async (label, resume, extra = []) => {
      const c = new Chat({ resume, extra, hooks: true });
      await c.turn(`L ${doing(load('CronList'), use('CronList', {}))}`);
      const jobs = lastResult(requests.filter((r) => r.session === c.id && lastResult(r).includes('obs') || lastResult(r).includes('recurring')).at(-1));
      const goal = await c.turn('/goal');
      await c.end();
      say(label, jobs, '| goal:', goal?.result);
      return c.id;
    };
    const a = new Chat({ hooks: true });
    await a.turn(`P1 ${doing(load('CronCreate'), use('CronCreate', { cron: '7 3 * * *', prompt: 'TICK', recurring: true }))}`);
    await a.turn('/goal the file goal.txt exists');
    const f = await list('a fork, the original open', a.id, [FORK]);
    await list('that fork resumed, the original open', f);
    await a.end();
    await list('that fork resumed, the original closed', f);
    await list('a fork, the original closed', a.id, [FORK]);
    await list('the original resumed', a.id);
  },

  async plan() {
    const plans = (id) => records(id).filter((r) => /^plan_mode/.test(r.attachment?.type ?? '')).map((r) => `${r.attachment.type} ${r.attachment.planFilePath?.split(/[\\/]/).at(-1)}`);
    const leave = async (label, c) => {
      const from = c.events.length;
      await c.turn(`X ${doing(load('ExitPlanMode'), use('ExitPlanMode', {}))}`);
      say(label, 'ExitPlanMode asks with a plan:', c.events.slice(from).find((e) => e.type === 'control_request')?.request.input.plan ?? 'none', '|', plans(c.id));
    };
    const a = new Chat({ mode: 'plan' });
    await a.turn('P1 plan');
    const file = records(a.id).find((r) => r.attachment?.type === 'plan_mode').attachment.planFilePath;
    await a.turn(`P2 ${doing(use('Write', { file_path: file, content: 'THE PLAN' }))}`);
    await a.end();
    const f = new Chat({ mode: 'plan', resume: a.id, extra: [FORK] });
    await leave('the fork', f);
    await f.end();
    const again = new Chat({ mode: 'plan', resume: a.id });
    await leave('the original', again);
    await again.end();
  },

  async failures() {
    const a = new Chat();
    await a.turn('P1');
    await a.end();
    await fork('a session that is not there', a.id, [], { resume: randomUUID() });
    await fork('a point that is not there', a.id, at(randomUUID()));
    const id = randomUUID();
    const down = new Chat({ resume: a.id, extra: [FORK, '--session-id', id], api: 'http://127.0.0.1:1' });
    const result = await down.turn('F1', 200_000);
    await down.end();
    say('the API is unreachable', result?.is_error, result?.result, '| log', !!logOf(id));
    const twice = new Chat({ resume: a.id, extra: [FORK, '--session-id', id] });
    await twice.exited;
    say('the same command again', twice.code, twice.stderr.trim());
    const other = join(ROOT, 'elsewhere');
    mkdirSync(other, { recursive: true });
    const c = await fork('from another folder', a.id, [], { folder: other });
    console.log('   its log is in', logOf(c.id).split(/[\\/]/).at(-2));
  },

  async model() {
    const settings = (model) => writeFileSync(join(cwd, '.claude/settings.json'), JSON.stringify({ model }));
    settings('opus');
    const a = new Chat({ model: 'sonnet' });
    await a.turn('P1');
    await a.end();
    settings('haiku');
    for (const [label, extra] of [['a resume', []], ['a fork', [FORK]]]) {
      const c = new Chat({ resume: a.id, model: null, extra });
      await c.turn('NEW');
      await c.end();
      say(`${label} with no --model`, c.init.model, '| the original', a.init.model);
    }
  },

  // The model and context window a fork gets with no --model, beside a resume of the same original, and one given the
  // id the original's log has. The forks go first: they leave the original's log alone, and a resume adds a turn to it.
  async window() {
    const ran = (c) => Object.entries(c.events.findLast((e) => e.type === 'result')?.modelUsage ?? {}).map(([model, u]) => `${model} ${u.contextWindow / 1000}K`).join(' + ') || 'no result';
    const rows = [];
    for (const settings of [undefined, 'haiku', 'claude-sonnet-4-5[1m]', 'claude-sonnet-4-5']) {
      writeFileSync(join(cwd, '.claude/settings.json'), JSON.stringify(settings ? { model: settings } : {}));
      for (const model of ['opus', 'claude-sonnet-4-5', 'claude-sonnet-4-5[1m]']) {
        const a = new Chat({ model });
        await a.turn('P1');
        await a.end();
        const got = {};
        for (const [label, named, extra] of [['fork', null, [FORK]], ['named', a.init.model.replace('[1m]', ''), [FORK]], ['resume', null, []]]) {
          const c = new Chat({ resume: a.id, model: named, extra });
          await c.turn('NEW');
          await c.end();
          got[label] = ran(c);
        }
        rows.push({ settings: settings ?? 'none', original: `${model}: ${ran(a)}`, ...got, same: got.fork === got.resume });
      }
    }
    for (const r of rows) console.log(`   settings ${r.settings} | original ${r.original} | fork ${r.fork} | resume ${r.resume} | ${r.same ? 'same' : 'DIFFERENT'} | a fork with the log's id as --model ${r.named}`);
  },

  async kill() {
    const load = async (name) => (await import(new URL(`../out/${name}.js`, import.meta.url))).default;
    const { ClaudeChat } = await load('claudeChat');
    const { newFork, forkSource, findForkLog, readForkTail } = await load('forkStart');
    // One original as it is, and one that was killed with a shell in the background: its fork runs a turn of its own first.
    const originals = [];
    for (const background of [false, true]) {
      const a = new Chat();
      await a.turn(`P1 ${'lorem '.repeat(60_000)}`);
      if (background) {
        await a.turn(`P2 ${doing({ tools: [{ name: 'Bash', input: { command: 'node wait.js 600000', run_in_background: true } }] })}`);
        a.child.kill();
      }
      await a.end();
      originals.push({ id: a.id, file: logOf(a.id), before: snapshot(a.id) });
    }
    const flags = ['--setting-sources', 'project', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}'];
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k))), ANTHROPIC_BASE_URL: API, ANTHROPIC_API_KEY: 'made-up', CLAUDE_CONFIG_DIR: CONFIG };
    const tally = {};
    const trial = async (n, ms) => {
      const { id, file } = originals[n % 2];
      const text = `F${n} hello`;
      const [draft, ids, back, starts] = [newFork(id), new Set(), [], []];
      let child;
      const source = forkSource(draft, (f) => findForkLog(f, file), () => ({ text: readFileSync(file, 'utf8'), working: false }));
      const chat = new ClaudeChat({
        sessionId: undefined, mode: 'acceptEdits', model: 'haiku', name: 'Fork: trial', launch: () => ({ exe: 'claude', cwd }),
        spawn: (exe, args, folder) => {
          starts.push(args.includes(FORK) ? 'fork' : 'resume');
          running.add((child = spawn(exe, [...args, ...flags], { cwd: folder, env, windowsHide: true })));
          return child;
        },
        onChange() {}, onUnsent: (texts) => back.push(...texts), log() {}, readLog: (since) => readForkTail(draft, file, since),
        fork: {
          ...source,
          start: () => {
            const start = source.start();
            ids.add(draft.id);
            return start;
          },
        },
      });
      chat.send(text);
      await sleep(ms);
      child.kill();
      while (chat.active) await sleep(20);
      const log = findForkLog(draft.id, file);
      const found = !log ? 'no log' : log.holds === 'message' ? 'the conversation logged' : 'a log just begun';
      const where = back.length ? 'message back in the box' : 'message in the log';
      chat.send(back[0] ?? 'NEXT');
      for (const end = Date.now() + 40_000; chat.status.busy && Date.now() < end; ) await sleep(30);
      await chat.end();
      const forks = [...ids].filter((f) => logOf(f) && records(f).some((r) => r.type === 'user'));
      const times = forks.flatMap(records).filter((r) => r.type === 'user' && textOf(r.message).startsWith(text)).length;
      const row = `${found}, ${where}, then ${starts.at(-1)}: ${forks.length} fork(s), the message ${times} time(s)`;
      tally[row] = (tally[row] ?? 0) + 1;
    };
    // The log appears about 1.5 to 2.2 s after the start here, with four at a time.
    const moments = Array.from({ length: 64 }, (_, i) => 1450 + i * 12);
    await Promise.all([0, 1, 2, 3].map(async (w) => {
      for (let i = w; i < moments.length; i += 4) await trial(i, moments[i]);
    }));
    say('killed at 64 moments', tally, 'originals', originals.map((o) => kept(o.id, o.before)));
  },

  async endings() {
    const { readOriginal } = (await import(new URL('../out/forkStart.js', import.meta.url))).default;
    const bash = (command) => ({ name: 'Bash', input: { command } });
    const hook = (command, more = {}) => [{ hooks: [{ type: 'command', command, ...more }] }];
    const answer = (name, value) => (writeFileSync(join(cwd, `${name}.js`), `setTimeout(() => console.log(JSON.stringify(${JSON.stringify(value)})), +process.argv[2] || 0);\n`), `node ${name}.js`);
    const context = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'from the hook' } };
    const one = { tools: [bash('node wait.js 10')] };
    const several = { tools: [bash('node wait.js 1500'), bash('node wait.js 10'), bash('node wait.js 700')] };
    for (const [label, hooks, extra, steps] of [
      ['a PostToolUse hook that stops the turn', { PostToolUse: hook(answer('stop', { continue: false, stopReason: 'enough' })) }, [], [one]],
      ['--max-turns 1', {}, ['--max-turns', '1'], [one]],
      ['several tools at once', {}, [], [several]],
      ['several tools, each with a hook', { PostToolUse: hook(answer('add', context)) }, [], [several]],
      ['a hook in the background', { PostToolUse: hook(`${answer('late', context)} 2500`, { async: true }) }, [], [one]],
      ['a Stop hook', { Stop: hook(answer('end', { systemMessage: 'seen' })) }, [], [one]],
      ['a Stop hook in the background', { Stop: hook(`${answer('slow', { systemMessage: 'seen' })} 1500`, { async: true }) }, [], [one]],
      ['a line sent during a tool', {}, [], [{ tools: [bash('node wait.js 4000')] }]],
    ]) {
      writeFileSync(join(cwd, '.claude/settings.json'), JSON.stringify({ hooks }));
      const c = new Chat({ hooks: true, extra });
      c.say(`P1 ${doing(...steps)}`);
      if (label.startsWith('a line')) {
        await c.calling('wait.js');
        c.say('Q1');
      }
      const result = await c.turnEnd();
      await sleep(4000);
      const main = records(c.id).filter((r) => r.uuid && !r.isSidechain);
      const at = (uuid) => main.findIndex((r) => r.uuid === uuid);
      const kind = (r) => r.attachment?.type ?? r.subtype ?? `${r.type}${Array.isArray(r.message?.content) ? `(${r.message.content.map((b) => b.type)})` : ''}${r.message?.stop_reason ? ` ${r.message.stop_reason}` : ''}`;
      // From the prompt on: each record, and the one it follows on from when that is not the one before it.
      const from = main.findIndex((r) => r.type === 'user');
      say(label, result?.subtype, '| judged', readOriginal(readFileSync(logOf(c.id), 'utf8')).open ? 'RUNNING' : 'over');
      console.log('  ', main.map((r, i) => `${i} ${kind(r)}${at(r.parentUuid) === i - 1 ? '' : ` <- ${at(r.parentUuid)}`}`).slice(from).join('; '));
      await c.end();
    }
  },

  async origin() {
    const made = [];
    const run = async (label, options, texts) => {
      const c = new Chat(options);
      for (const text of texts) await c.turn(text, 120_000);
      await c.end();
      made.push(c.id);
      const usage = c.events.filter((e) => e.type === 'assistant').at(-1)?.message.usage;
      say(label, c.id.slice(0, 8), 'derived-from', derived(c.id), '| cache read', usage?.cache_read_input_tokens, 'written', usage?.cache_creation_input_tokens);
      return c.id;
    };
    const word = 'Use no tools and answer in one line: which words did I ask you to remember?';
    const a = await run('A, the original (2 turns)', {}, ['Remember the word apple. Reply ok.', 'Remember the word banana. Reply ok.']);
    const b = await run('B, a fork of A (1 turn)', { resume: a, extra: [FORK] }, [word]);
    const c = await run('C, a fork of B (1 turn)', { resume: b, extra: [FORK] }, [word]);
    await run('a fork of A, /clear in the same process (1 turn)', { resume: a, extra: [FORK] }, [word, '/clear']);
    const cleared = await run('B resumed, then /clear', { resume: b }, ['/clear']);
    await run('C resumed, then /clear', { resume: c }, ['/clear']);
    await run('a fork of the cleared session', { resume: cleared, extra: [FORK] }, ['/context']);
    console.log('\nsessions made:', [...new Set(made)].join(' '));
  },
};

try {
  for (const name of picked) {
    if (!cases[name]) throw new Error(`no case ${name}`);
    cwd = join(ROOT, name);
    for (const d of ['.claude/agents', '.claude/commands']) mkdirSync(join(cwd, d), { recursive: true });
    writeFileSync(join(cwd, 'wait.js'), "setTimeout(() => console.log('waited'), +process.argv[2]);\n");
    console.log(`\n==== ${name}`);
    await cases[name]();
  }
} finally {
  running.forEach((child) => child.kill());
  server.closeAllConnections();
  server.close();
}
