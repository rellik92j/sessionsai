// A stand-in for the Claude API, for the scripts here that run the real Claude Code without calling a model
// (check-chat-agent-cards.mjs, check-unfinished-agents-notice.mjs). Not part of the extension.
//
// It answers "ok", or what the last prompt says after `#do`: a JSON list of steps, each
// `{ text?, tools?: [{ name, input }], slow?, stop?, hold?, fail? }` (`slow`: ms between words; `stop`: another stop reason;
// `hold`: ms between the text and what follows it; `fail`: answer with an API error).

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A prompt that has the steps `steps` played for it. */
export const doing = (...steps) => `#do ${JSON.stringify(steps)}`;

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
    // Claude Code asks for more by itself after some stop reasons: the next step answers that.
    else if (plain(text) && !blocks.some((b) => b.type === 'tool_result') && !steps.some((s) => s.stop)) [at, steps] = [i, []];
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
  const stop_reason = step.stop ?? (step.tools ? 'tool_use' : 'end_turn');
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
    if (block.type === 'text' && step.hold) await sleep(step.hold);
  }
  send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } });
  send('message_stop', {});
  res.end();
}

/**
 * Starts it on a free port. `env(root)` is what Claude Code needs to talk to it, with nothing of the session the script
 * may run in, and its logs under `<root>/config`, so that ~/.claude is not touched.
 */
export async function startStandInApi() {
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => serve(req, res, data));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    env: (root) => ({
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k))),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      ANTHROPIC_API_KEY: 'made-up',
      CLAUDE_CONFIG_DIR: path.join(root, 'config'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_FORK_SUBAGENT: '1',
    }),
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
