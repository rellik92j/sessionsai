// A minimal MCP client over stdio, for the tests that run the bundled agent vault server (vendor/vault/mcp-server.cjs).
const { spawn } = require('node:child_process');

/** Starts `entry` (a stdio server entry as SessionsAI writes it), in the folder `cwd`. `close()` resolves once the process has ended. */
async function connect(entry, cwd) {
  const child = spawn(entry.command, entry.args, { cwd, env: { ...process.env, ...entry.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const waiting = new Map();
  let rest = '';
  let errors = '';
  let id = 0;
  child.stderr.on('data', (d) => (errors += d));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop();
    for (const m of lines.filter((l) => l.trim()).map((l) => JSON.parse(l))) {
      waiting.get(m.id)?.resolve(m);
      waiting.delete(m.id);
    }
  });
  const exited = new Promise((resolve) => child.on('close', resolve));
  void exited.then(() => waiting.forEach((w) => w.reject(new Error(`the server ended: ${errors}`))));
  const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, { resolve: (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)), reject });
      send({ id, method, params });
    });
  const { instructions } = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  send({ method: 'notifications/initialized' });
  return {
    instructions,
    tools: async () => (await request('tools/list')).tools,
    /** The tool's result: `{ isError?, content }`. */
    call: (name, args) => request('tools/call', { name, arguments: args }),
    close: () => (child.stdin.end(), child.kill(), exited),
  };
}

module.exports = { connect };
