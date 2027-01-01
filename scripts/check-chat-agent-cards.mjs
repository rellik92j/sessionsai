// Checks what Chat here does with the card of a subagent that asks for permission, or of a fork that asks a question, while
// the main turn runs, ends or is stopped (SA-892). It runs the real Claude Code with the chat's own code. The findings are
// in docs/dev/claude-stream-json.md, section 6. Not part of the extension: it is not bundled, not tested, not packaged.
//
//   npm run compile
//   node scripts/check-chat-agent-cards.mjs --dir <scratch-dir> [--claude <program>] [--raw] [case]...
//
// Cases: answered, message, fork, late, failed, stop, stop-agent, stop-parent, model-stops, resumed, queued, foreground,
// restart, restart-remote, end. All of them when none is named. `--raw` prints each request, withdrawal, notification and
// result as it came. The exit code is 1 when a case doesn't do what it should.
//
// No model is called. Claude Code talks to a small server in this script (`ANTHROPIC_BASE_URL`, a made-up key) and keeps
// its logs under <scratch-dir>/config (`CLAUDE_CONFIG_DIR`), so ~/.claude is not touched. The server answers "ok", or what
// the last prompt says after `#do`: a JSON list of steps, each `{ text?, tools?: [{ name, input }], slow?, fail? }` (`slow`:
// ms between words; `fail`: answer with an API error). Delete <scratch-dir> afterwards.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const { ClaudeChat } = createRequire(import.meta.url)('../out/claudeChat.js');

const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : argv.splice(at, 2)[1];
};
const [dir, exe = 'claude'] = [option('--dir'), option('--claude')];
const raw = argv.includes('--raw');
const picked = argv.filter((a) => !a.startsWith('--'));
if (!dir) {
  console.error('usage: node scripts/check-chat-agent-cards.mjs --dir <scratch-dir> [--claude <program>] [--raw] [case]...');
  process.exit(2);
}
const ROOT = path.resolve(dir).replace(/^[a-z]:/, (d) => d.toUpperCase());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- The stand-in for the API

const plain = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
async function serve(req, res, data) {
  if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
    res.writeHead(req.url.includes('count_tokens') ? 200 : 404, { 'content-type': 'application/json' });
    return res.end('{"input_tokens":1000}');
  }
  const body = JSON.parse(data);
  // The last prompt decides: its steps, one per reply since it, and "ok" once they are done or when it has none.
  let [at, steps] = [-1, []];
  body.messages.forEach((m, i) => {
    if (m.role !== 'user') return;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    const hit = [...text.matchAll(/#do (\[.*\])/g)].at(-1);
    if (hit) [at, steps] = [i, JSON.parse(hit[1])];
    else if (plain(text) && !blocks.some((b) => b.type === 'tool_result')) [at, steps] = [i, []];
  });
  const step = steps[body.messages.slice(at + 1).filter((m) => m.role === 'assistant').length] ?? { text: 'ok' };
  if (step.fail) {
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"made up"}}');
  }
  const id = () => randomUUID().replaceAll('-', '').slice(0, 24);
  // `TASK` in a tool's input stands for the first agent id the conversation names: a model reads it from the tool result.
  const agent = /agentId: ([\w-]+)/.exec(data)?.[1] ?? '';
  const content = [
    ...(step.text !== undefined || !step.tools ? [{ type: 'text', text: step.text ?? 'ok' }] : []),
    ...(step.tools ?? []).map((t) => ({ type: 'tool_use', id: `toolu_${id()}`, name: t.name, input: JSON.parse(JSON.stringify(t.input).replaceAll('"TASK"', JSON.stringify(agent))) })),
  ];
  const message = {
    id: `msg_${id()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000, output_tokens: 5 },
  };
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

// ---- One chat, with the real Claude Code

const running = new Set();
let cwd;
let failures = 0;
const check = (what, ok, detail = '') => {
  failures += ok ? 0 : 1;
  console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail ? `: ${detail}` : ''}`);
};

class Run {
  constructor() {
    this.events = [];
    this.turns = 0;
    // Nothing of the session this script may run in.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k)));
    Object.assign(env, {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'made-up',
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'config'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_FORK_SUBAGENT: '1',
    });
    this.chat = new ClaudeChat({
      sessionId: undefined, mode: 'ask', model: 'haiku', launch: () => ({ exe, cwd }),
      extraArgs: ['--setting-sources', 'project', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}'],
      spawn: (program, args, folder) => {
        const child = spawn(program, args, { cwd: folder, env, windowsHide: true });
        running.add(child);
        this.child = child;
        child.on('exit', () => {
          running.delete(child);
          this.note({ type: 'exit' });
        });
        let buffer = '';
        child.stdout.on('data', (chunk) => {
          const lines = (buffer + chunk).split('\n');
          buffer = lines.pop();
          lines.filter((l) => l.trim()).forEach((l) => this.note(JSON.parse(l)));
        });
        return child;
      },
      onChange() {}, onUnsent() {}, log() {}, onTurnEnd: () => this.turns++,
    });
  }
  note(e) {
    this.events.push(e);
    if (!raw) return;
    const line =
      e.type === 'control_request' ? `asks ${e.request.tool_name}, agent_id ${e.request.agent_id ?? 'none'}`
      : e.type === 'control_cancel_request' ? 'withdrawn'
      : e.subtype === 'task_started' || e.subtype === 'task_notification' ? `${e.subtype} ${e.task_id} run ${e.run_id ?? 'none'} ${e.status ?? `depth ${e.spawn_depth ?? 1}`}`
      : e.type === 'result' ? `result ${e.subtype}, error ${e.is_error}`
      : e.type === 'exit' ? 'exit' : undefined;
    if (line) console.log(`        ${line}`);
  }
  get cards() {
    return this.chat.live.pieces.filter((p) => p.kind === 'permission');
  }
  get open() {
    return this.chat.live.pendingPermissions();
  }
  async until(what, test, ms = 40_000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (test()) return true;
    check(what, false, `not within ${ms / 1000} s; cards ${JSON.stringify(this.cards.map((c) => [c.toolName, c.state, c.why]))}`);
    throw new Error('given up');
  }
  /** Sends `text`, and waits for `count` cards to be open. */
  async ask(text, count = 1) {
    this.chat.send(text);
    await this.until('a card', () => this.open.length === count);
  }
  idle(turns) {
    return this.until(`turn ${turns} to end`, () => this.turns >= turns && !this.chat.status.busy);
  }
  runs(subtype) {
    return this.events.filter((e) => e.subtype === subtype);
  }
  /** The one agent runs for the second time, and its card is open. The first run's notice, once more, leaves it open. */
  async secondRun() {
    const [first, second] = this.runs('task_started');
    check('the same agent, another run', first.task_id === second.task_id && !!first.run_id && !!second.run_id && first.run_id !== second.run_id);
    const [notice] = this.runs('task_notification');
    check("the first run's notice names that run", notice.run_id === first.run_id);
    this.child.stdout.emit('data', Buffer.from(`${JSON.stringify(notice)}\n`));
    check('the card stays when that notice comes late', this.open.length === 1 && this.open[0].agentId === first.task_id);
    check('Allow is taken', this.chat.answer(this.open[0].requestId, true));
    await this.until('the second run to end', () => this.runs('task_notification').some((e) => e.run_id === second.run_id));
    check('the answer reached the agent, which went on and ended', existsSync(path.join(cwd, 'a.txt')));
  }
  /** The answer reached the agent: the file it writes is there, and it has reported back. */
  async done(file) {
    await this.until('the agent to write its file', () => existsSync(path.join(cwd, file)));
    await this.until('the agent to end', () => this.events.some((e) => e.subtype === 'task_notification' && e.status === 'completed'));
    check('the answer reached the agent, which went on and ended', true);
  }
}

// ---- The cases

const doing = (...steps) => `#do ${JSON.stringify(steps)}`;
const slowly = { text: 'the main turn goes on for a while with these words', slow: 500 };
const write = (file) => ({ tools: [{ name: 'Write', input: { file_path: path.join(cwd, file), content: 'made up\n' } }] });
const agent = (steps, { type = 'general-purpose', background = true } = {}) => ({
  tools: [{ name: 'Agent', input: { description: 'a made-up job', prompt: `Do this. ${doing(...steps)}`, subagent_type: type, run_in_background: background } }],
});
const question = { tools: [{ name: 'AskUserQuestion', input: { questions: [{ question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: 'red' }, { label: 'Blue', description: 'blue' }] }] } }] };
const done = { text: 'done' };
/** The main session's steps that send the first agent a message, which holds the steps of its next run. */
const message = (steps) => [
  { tools: [{ name: 'ToolSearch', input: { query: 'select:SendMessage', max_results: 1 } }] },
  { tools: [{ name: 'SendMessage', input: { to: 'TASK', message: `Go on. ${doing(...steps)}`, summary: 'go on' } }] },
];
const STOPPED = 'What asked for it was stopped first.';

const cases = {
  async answered(r) {
    await r.ask(doing(agent([write('a.txt'), done]), slowly));
    check('the card names its agent', r.open[0].agentId === r.events.find((e) => e.subtype === 'task_started')?.task_id);
    await r.idle(1);
    check('the card stays after the turn', r.open.length === 1);
    check('the chat waits for the user, with no turn', r.chat.status.awaiting === 1 && !r.chat.status.busy);
    check('Allow is taken', r.chat.answer(r.open[0].requestId, true));
    await r.done('a.txt');
  },
  async message(r) {
    await r.ask(doing(agent([write('a.txt'), done]), slowly));
    await r.idle(1);
    r.chat.send('hello');
    await r.idle(2);
    check('the card stays after another turn', r.open.length === 1);
    check('Allow is taken', r.chat.answer(r.open[0].requestId, true));
    await r.done('a.txt');
  },
  async fork(r) {
    await r.ask(doing(agent([question, write('a.txt'), done], { type: 'fork' }), slowly));
    await r.idle(1);
    check("the fork's questions stay", r.open.length === 1 && r.open[0].toolName === 'AskUserQuestion' && !!r.open[0].agentId);
    check('the answers are taken', r.chat.answerQuestions(r.open[0].requestId, [{ options: [1] }]));
    await r.until('the next card', () => r.open.length === 1);
    r.chat.answer(r.open[0].requestId, true);
    await r.done('a.txt');
  },
  /** It asks only once the turn is over, and another turn runs while its card waits. */
  async late(r) {
    r.chat.send(doing(agent([{ tools: [{ name: 'Glob', input: { pattern: '*.none' } }], text: 'the agent takes some time before it asks', slow: 700 }, write('a.txt'), done]), done));
    await r.idle(1);
    check('no card yet', !r.cards.length);
    await r.until('a card', () => r.open.length === 1);
    r.chat.send('hello');
    await r.idle(2);
    check('the card stays after the next turn', r.open.length === 1);
    r.chat.answer(r.open[0].requestId, true);
    await r.done('a.txt');
  },
  async failed(r) {
    await r.ask(doing(agent([write('a.txt'), done]), { ...slowly, tools: [{ name: 'Glob', input: { pattern: '*.none' } }] }, { fail: true }));
    await r.idle(1);
    check('the turn failed', r.events.find((e) => e.type === 'result')?.is_error === true);
    check('the card stays', r.open.length === 1);
    r.chat.answer(r.open[0].requestId, true);
    await r.done('a.txt');
  },
  async stop(r) {
    await r.ask(doing(agent([write('a.txt'), done]), slowly));
    r.chat.interrupt();
    check('Stop denies the card', r.cards[0].state === 'denied' && r.cards[0].why === 'Stopped before it was answered.');
    await r.idle(1);
    await r.until('the agent to be stopped', () => r.events.some((e) => e.subtype === 'task_notification' && e.status === 'stopped'));
    check('no card is open', !r.open.length && !r.chat.status.awaiting);
  },
  async 'stop-agent'(r) {
    await r.ask(doing(agent([write('a.txt'), done]), slowly));
    await r.idle(1);
    check('the agent is stopped', (await r.chat.stopTask(r.open[0].agentId)) === 'stopped');
    check('its card closes and says why', !r.open.length && r.cards.at(-1)?.why === STOPPED, r.cards.at(-1)?.why);
    check('the request was withdrawn', r.events.some((e) => e.type === 'control_cancel_request'));
  },
  async 'stop-parent'(r) {
    await r.ask(doing(agent([agent([write('a.txt'), done], { background: false }), done]), slowly));
    await r.idle(1);
    const [parent, child] = r.events.filter((e) => e.subtype === 'task_started').map((e) => e.task_id);
    check("the card is the parent's own subagent's", r.open[0].agentId === child && child !== parent);
    check('the parent is stopped', (await r.chat.stopTask(parent)) === 'stopped');
    check('the card closes and says why', !r.open.length && r.cards.at(-1)?.why === STOPPED, r.cards.at(-1)?.why);
  },
  async 'model-stops'(r) {
    await r.ask(doing(agent([write('a.txt'), done]), slowly));
    await r.idle(1);
    r.chat.send(doing({ tools: [{ name: 'ToolSearch', input: { query: 'select:TaskStop', max_results: 1 } }] }, { tools: [{ name: 'TaskStop', input: { task_id: 'TASK' } }] }, done));
    await r.idle(2);
    check('the card closes and says why', !r.open.length && r.cards.at(-1)?.why === STOPPED, r.cards.at(-1)?.why);
  },
  /**
   * An agent that has ended is sent a message: it runs again under the same id, and asks. Real logs have the first run's
   * notice after that at times. Here it came first each time, so the script gives it to the chat once more.
   */
  async resumed(r) {
    r.chat.send(doing(agent([done]), done));
    await r.until('the first run to end', () => r.runs('task_notification').length === 1);
    await r.idle(1);
    await r.ask(doing(...message([write('a.txt'), done]), slowly));
    await r.idle(2);
    await r.secondRun();
  },
  /** The same for a message queued while the first run's last words are still coming. */
  async queued(r) {
    r.chat.send(doing(agent([{ text: 'these are the last words of the first run and they take a while to come', slow: 400 }]), ...message([write('a.txt'), done]), slowly));
    await r.until('a card', () => r.open.length === 1);
    await r.idle(1);
    await r.secondRun();
  },
  async foreground(r) {
    await r.ask(doing(agent([write('a.txt'), done], { background: false }), done));
    check('its request names it too', !!r.open[0].agentId);
    r.chat.interrupt();
    await r.idle(1);
    check('no card is open', !r.open.length);
  },
  async restart(r) {
    await r.ask(doing(agent([write('a.txt'), write('b.txt'), done]), slowly));
    await r.idle(1);
    const from = r.events.length;
    r.chat.setMode('acceptEdits');
    check('the card is denied and says why', r.cards.at(-1).state === 'denied' && /restarted/.test(r.cards.at(-1).why), r.cards.at(-1).why);
    await r.until('Claude Code to exit', () => r.events.slice(from).some((e) => e.type === 'exit'));
    check('it asked nothing more', !r.events.slice(from).some((e) => e.type === 'control_request'));
    r.chat.send('hello');
    await r.idle(2);
    check('no card is open', !r.open.length);
  },
  /**
   * With Remote Control on, stdin closes only once it is off, or after a second. The script says it is on and keeps the
   * reply from the chat, so the agent has that second to ask again.
   */
  async 'restart-remote'(r) {
    await r.ask(doing(agent([write('a.txt'), write('b.txt'), done]), slowly));
    await r.idle(1);
    const from = r.events.length;
    r.chat.remote = { state: 'on' };
    r.chat.remoteReply = () => true;
    r.chat.setMode('acceptEdits');
    await r.until('the agent to ask again', () => r.events.slice(from).some((e) => e.type === 'control_request'));
    await sleep(50);
    check('it gets no card', !r.open.length && r.cards.length === 1);
    await r.until('Claude Code to exit', () => r.events.slice(from).some((e) => e.type === 'exit'));
    check('it was denied, not cut off', r.chat.live.pieces.some((p) => p.kind === 'notice' && /being restarted/.test(p.text)));
  },
  async end(r) {
    await r.ask(doing(agent([write('a.txt'), done]), slowly));
    await r.idle(1);
    const ended = r.chat.end();
    check('the card is denied and says why', r.cards.at(-1).state === 'denied' && /ended/.test(r.cards.at(-1).why), r.cards.at(-1).why);
    await ended;
    check('no card is open', !r.open.length);
  },
};

try {
  for (const name of picked.length ? picked : Object.keys(cases)) {
    if (!cases[name]) throw new Error(`no case ${name}`);
    cwd = path.join(ROOT, `${name}-${Date.now()}`);
    mkdirSync(cwd, { recursive: true });
    console.log(`\n== ${name}`);
    const r = new Run();
    await cases[name](r).catch((e) => e.message === 'given up' || check('no error', false, e.stack));
    await r.chat.stopNow();
  }
} finally {
  running.forEach((child) => child.kill());
  server.closeAllConnections();
  server.close();
}
console.log(failures ? `\n${failures} failed.` : '\nAll as they should be.');
process.exitCode = failures ? 1 : 0;
