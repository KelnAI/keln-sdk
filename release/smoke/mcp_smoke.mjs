// The installed keln-mcp binary, started as a client starts it: node mcp_smoke.mjs <path to keln-mcp> <version>.
// It speaks MCP over stdio (one JSON message per line): initialize, then tools/list. Listing tools calls no API, so a
// placeholder key is enough. Closing stdin must end the server.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [bin, version] = process.argv.slice(2);
const fail = (what) => {
  console.error(`FAIL: ${what}`);
  process.exit(1);
};
const server = spawn(bin, [], { env: { ...process.env, KELN_API_KEY: 'sk-smoke-placeholder' }, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
server.stderr.on('data', (d) => (stderr += d));
const answers = new Map();
createInterface({ input: server.stdout }).on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    fail(`stdout carried something that is not MCP: ${line.slice(0, 200)}`);
  }
  if (msg.id !== undefined) answers.get(msg.id)?.(msg);
});
const ask = (id, method, params) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${method} in 15 s; stderr: ${stderr.slice(0, 500)}`)), 15000);
    answers.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

try {
  const init = await ask(1, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'release-check', version: '0' },
  });
  if (init.error) fail(`initialize: ${JSON.stringify(init.error)}`);
  if (init.result.serverInfo?.version !== version) fail(`serverInfo.version ${init.result.serverInfo?.version} is not ${version}`);
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await ask(2, 'tools/list', {});
  if (list.error) fail(`tools/list: ${JSON.stringify(list.error)}`);
  const names = list.result.tools.map((t) => t.name);
  for (const want of ['create_sandbox', 'run_command', 'read_file', 'write_file', 'delete_sandbox', 'web_search', 'web_fetch']) {
    if (!names.includes(want)) fail(`tools/list has no ${want}: ${names.join(', ')}`);
  }
  if (stderr.includes('sk-smoke-placeholder')) fail('the key reached the log');
  const exit = new Promise((resolve) => server.on('exit', (code) => resolve(code)));
  server.stdin.end();
  const code = await Promise.race([exit, new Promise((r) => setTimeout(() => r('still running'), 5000))]);
  if (code !== 0) fail(`after stdin closed the server ended with ${code}`);
  console.log(JSON.stringify({ mcp: version, protocol: init.result.protocolVersion, tools: names.length, ok: true }));
} catch (e) {
  server.kill();
  fail(String(e));
}
