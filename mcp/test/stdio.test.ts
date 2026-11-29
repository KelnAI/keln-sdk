/** The built binary, as an MCP client starts it: `npm test` builds it first. Runs against the SDK's fake of the API. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_KEY, FakeKeln } from '../../sdk/typescript/test/fake-keln.js';
import { eventually } from './helpers.js';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

type Frame = { jsonrpc: string; id?: number; result?: any; error?: unknown };

/** The binary on raw pipes, with what it writes to each kept. */
class Raw {
  readonly child: ChildProcessWithoutNullStreams;
  stdout = '';
  stderr = '';
  readonly #exited: Promise<[number | null, NodeJS.Signals | null]>;

  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [BIN], { env: { PATH: process.env.PATH ?? '', ...env } });
    this.#exited = once(this.child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.stdout += chunk.toString('utf8');
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
  }

  get frames(): Frame[] {
    return this.stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Frame);
  }

  send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  async request(id: number, method: string, params: Record<string, unknown>): Promise<Frame> {
    this.send({ id, method, params });
    await eventually(() => this.stdout.split('\n').some((line) => line.includes(`"id":${id}`)), 10_000);
    return this.frames.find((frame) => frame.id === id) as Frame;
  }

  async open(): Promise<void> {
    await this.request(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'raw', version: '0.0.0' },
    });
    this.send({ method: 'notifications/initialized' });
  }

  async exit(): Promise<[number | null, NodeJS.Signals | null]> {
    return await this.#exited;
  }
}

describe('the keln-mcp binary', () => {
  let fake: FakeKeln;
  const env = (): Record<string, string> => ({ KELN_API_KEY: FAKE_KEY, KELN_SANDBOX_URL: fake.url });
  const open: Raw[] = [];

  const raw = (variables: Record<string, string> = env()): Raw => {
    const process = new Raw(variables);
    open.push(process);
    return process;
  };

  beforeEach(async () => {
    fake = await new FakeKeln().start();
  });

  afterEach(async () => {
    for (const process of open.splice(0)) process.child.kill('SIGKILL');
    await fake.stop();
  });

  it('writes nothing but MCP frames to stdout, and the key nowhere', async () => {
    const mcp = raw();
    await mcp.open();
    const listed = await mcp.request(2, 'tools/list', {});
    expect(listed.result.tools).toHaveLength(20);

    const call = async (id: number, name: string, args: Record<string, unknown>): Promise<Frame> => {
      return await mcp.request(id, 'tools/call', { name, arguments: args });
    };
    const created = await call(3, 'create_sandbox', {});
    const sandbox_id = (JSON.parse(created.result.content[0].text) as { id: string }).id;
    fake.programs.set('noisy', async (ctx) => {
      ctx.stdout('to stdout\n');
      ctx.stderr('to stderr\n');
      return 1;
    });
    expect((await call(4, 'run_command', { sandbox_id, command: 'noisy' })).result.isError).toBeUndefined();
    expect((await call(5, 'read_file', { sandbox_id, path: '/no/such/file' })).result.isError).toBe(true);
    expect((await call(6, 'get_sandbox', {})).result.isError).toBe(true); // refused by the schema
    fake.inject('GET', /\/files\/list$/, 200, '{}');
    const failed = await call(7, 'list_files', { sandbox_id, path: '/tmp' }); // an unexpected error inside the server: it logs
    expect(failed.result.content[0].text).toBe('Something went wrong. Please try again.');
    await mcp.request(8, 'no/such/method', {});

    mcp.child.stdin.end();
    expect(await mcp.exit()).toEqual([0, null]);

    expect(mcp.frames.length).toBeGreaterThanOrEqual(8);
    for (const frame of mcp.frames) expect(frame.jsonrpc).toBe('2.0');
    expect(mcp.stderr).toContain('TypeError'); // the failure's log went to stderr
    expect(mcp.stdout + mcp.stderr).not.toContain(FAKE_KEY);
  });

  it('serves the 2026-07-28 protocol and clients still on 2025-11-25', async () => {
    const options = [
      { versions: undefined, expected: '2025-11-25' },
      { versions: { mode: 'auto' as const }, expected: '2026-07-28' },
      { versions: { mode: { pin: '2026-07-28' } }, expected: '2026-07-28' },
    ];
    for (const { versions, expected } of options) {
      const transport = new StdioClientTransport({ command: process.execPath, args: [BIN], env: env(), stderr: 'ignore' });
      const client = new Client({ name: 'test', version: '0.0.0' }, versions === undefined ? {} : { versionNegotiation: versions });
      await client.connect(transport);
      try {
        expect(client.getNegotiatedProtocolVersion()).toBe(expected);
        expect((await client.listTools()).tools).toHaveLength(20);
        const created = await client.callTool({ name: 'create_sandbox', arguments: {} });
        const sandbox_id = (JSON.parse((created.content as { text: string }[])[0]?.text ?? '') as { id: string }).id;
        const ran = await client.callTool({ name: 'run_command', arguments: { sandbox_id, command: 'echo hi' } });
        expect(JSON.parse((ran.content as { text: string }[])[0]?.text ?? '')).toMatchObject({ exit_code: 0, stdout: 'hi\n' });
        const refused = await client.callTool({ name: 'get_sandbox', arguments: { sandbox_id: 'sbx_nope' } });
        expect(refused).toMatchObject({ isError: true, content: [{ text: 'sandbox_not_found: No such sandbox.' }] });
      } finally {
        await client.close();
      }
    }
  });

  it('exits cleanly when stdin closes', async () => {
    const mcp = raw();
    await mcp.open();
    mcp.child.stdin.end();
    expect(await mcp.exit()).toEqual([0, null]);
  });

  it('exits cleanly when stdin closes with a call still running, and closes its stream', async () => {
    const sandbox = fake.addSandbox();
    const mcp = raw();
    await mcp.open();
    mcp.send({ id: 2, method: 'tools/call', params: { name: 'run_command', arguments: { sandbox_id: sandbox.id, command: 'sleep infinity' } } });
    await eventually(() => [...sandbox.commands.values()].some((command) => command.listeners.size === 1));
    mcp.child.stdin.end();
    expect(await mcp.exit()).toEqual([0, null]);
    await eventually(() => [...sandbox.commands.values()].every((command) => command.listeners.size === 0));
    expect(mcp.stderr).toBe(''); // a call the client walked away from is not a failure to log
  });

  it('stops a sandbox still starting when stdin closes, so nothing is left billing', async () => {
    fake.nextCreate = { state: 'starting', polls: 1_000_000 };
    const mcp = raw();
    await mcp.open();
    mcp.send({ id: 2, method: 'tools/call', params: { name: 'create_sandbox', arguments: {} } });
    await eventually(() => fake.sandboxes.size === 1);
    mcp.child.stdin.end();
    expect(await mcp.exit()).toEqual([0, null]);
    expect(fake.only().state).toBe('stopped');
  });

  it('takes a tool call past the 10 MiB the library would close the connection at', async () => {
    const sandbox = fake.addSandbox();
    const mcp = raw();
    await mcp.open();
    const content = 'x'.repeat(11 * 1024 * 1024);
    const written = await mcp.request(2, 'tools/call', {
      name: 'write_file',
      arguments: { sandbox_id: sandbox.id, path: '/tmp/big', content },
    });
    expect(written.result.isError).toBeUndefined();
    expect(sandbox.files.get('/tmp/big')?.length).toBe(content.length);
  });

  it('says on stderr that it has no key, in words for the person setting up the client, and exits at once', async () => {
    for (const env of [{}, { KELN_API_KEY: '' }] as Record<string, string>[]) {
      const mcp = raw(env);
      expect(await mcp.exit()).toEqual([1, null]);
      expect(mcp.stderr).toBe('keln-mcp: set KELN_API_KEY to your Keln API key.\n');
      expect(mcp.stdout).toBe('');
    }
  });
});
