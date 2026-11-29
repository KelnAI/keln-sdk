/** The server's behaviour list, and the tool list pinned. */
import { readFileSync } from 'node:fs';
import { Sandboxes, VERSION as SDK_VERSION } from '@keln.ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { Program, ProgramContext } from '../../sdk/typescript/test/fake-keln.js';
import { imageType, INSTRUCTIONS, MAX_OUTPUT_CHARS, TOOL_NAMES, VERSION } from '../src/server.js';
import { FAKE_KEY, eventually, sleep, useServer } from './helpers.js';

const printing = (text: string): Program => {
  return async (ctx: ProgramContext) => {
    ctx.stdout(text);
    return 0;
  };
};

const running = (text: string): Program => {
  return async (ctx: ProgramContext) => {
    ctx.stdout(text);
    await ctx.killed;
    return 0;
  };
};

describe('the tool list', () => {
  const server = useServer();

  const TOOLS: Record<string, { title: string; annotations: Record<string, boolean>; inputs: string[] }> = {
    create_sandbox: {
      title: 'Create sandbox',
      annotations: { destructiveHint: false },
      inputs: ['template', 'image', 'cpu', 'memory_mb', 'timeout_s', 'metadata', 'network', 'env'],
    },
    list_sandboxes: { title: 'List sandboxes', annotations: { readOnlyHint: true }, inputs: ['state', 'metadata'] },
    get_sandbox: { title: 'Get sandbox', annotations: { readOnlyHint: true }, inputs: ['sandbox_id'] },
    delete_sandbox: { title: 'Delete sandbox', annotations: { destructiveHint: true }, inputs: ['sandbox_id'] },
    set_sandbox_timeout: {
      title: 'Set sandbox timeout',
      annotations: { idempotentHint: true, destructiveHint: true },
      inputs: ['sandbox_id', 'timeout_s'],
    },
    pause_sandbox: { title: 'Pause sandbox', annotations: { idempotentHint: true, destructiveHint: false }, inputs: ['sandbox_id'] },
    resume_sandbox: {
      title: 'Resume sandbox',
      annotations: { idempotentHint: true, destructiveHint: false },
      inputs: ['sandbox_id', 'timeout_s'],
    },
    snapshot_sandbox: { title: 'Save sandbox as image', annotations: { destructiveHint: false }, inputs: ['sandbox_id', 'metadata'] },
    list_images: { title: 'List images', annotations: { readOnlyHint: true }, inputs: ['state'] },
    delete_image: { title: 'Delete image', annotations: { destructiveHint: true }, inputs: ['image_id'] },
    run_command: {
      title: 'Run command',
      annotations: { destructiveHint: true, openWorldHint: true },
      inputs: ['sandbox_id', 'command', 'background', 'cwd', 'env', 'user', 'timeout_s', 'stdin', 'max_output_chars'],
    },
    command_output: {
      title: 'Read command output',
      annotations: { readOnlyHint: true },
      inputs: ['sandbox_id', 'command_id', 'wait_s', 'max_output_chars'],
    },
    send_stdin: { title: 'Send input to command', annotations: { destructiveHint: true }, inputs: ['sandbox_id', 'command_id', 'data', 'close'] },
    kill_command: { title: 'Stop command', annotations: { destructiveHint: true }, inputs: ['sandbox_id', 'command_id'] },
    read_file: { title: 'Read file', annotations: { readOnlyHint: true }, inputs: ['sandbox_id', 'path', 'encoding'] },
    write_file: { title: 'Write file', annotations: { destructiveHint: true }, inputs: ['sandbox_id', 'path', 'content', 'encoding'] },
    list_files: { title: 'List files', annotations: { readOnlyHint: true }, inputs: ['sandbox_id', 'path'] },
    open_port: { title: 'Open preview port', annotations: { destructiveHint: false }, inputs: ['sandbox_id', 'port', 'public'] },
    web_search: {
      title: 'Search the web',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputs: ['query', 'max_results', 'allowed_domains', 'blocked_domains', 'max_age_hours'],
    },
    web_fetch: {
      title: 'Read web pages',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputs: ['urls', 'query', 'max_chars'],
    },
  };

  it('has the 20 tools, with their annotations and inputs', async () => {
    const { tools } = await server.client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(Object.keys(TOOLS));
    expect(tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    for (const tool of tools) {
      const expected = TOOLS[tool.name];
      expect(tool.annotations, tool.name).toEqual(expected?.annotations);
      expect(tool.title, tool.name).toBe(expected?.title);
      expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).toEqual(expected?.inputs);
    }
  });

  it("gives every tool what Claude's directory asks: a title, and a read-only or destructive hint", async () => {
    const { tools } = await server.client.listTools();
    for (const tool of tools) {
      expect(tool.title, tool.name).toMatch(/^[A-Z][a-z ]+$/);
      const a = tool.annotations ?? {};
      expect(a.readOnlyHint === true || typeof a.destructiveHint === 'boolean', tool.name).toBe(true);
      expect(a.readOnlyHint === true && a.destructiveHint === true, tool.name).toBe(false);
    }
  });

  it('says how to use the server as a whole, in plain language', () => {
    const text = server.client.getInstructions() ?? '';
    expect(text).toBe(INSTRUCTIONS);
    expect(text).toContain('bills while it runs');
    expect(text).toContain('300 seconds');
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });

  it('tells a model what it needs, in plain language', async () => {
    const { tools } = await server.client.listTools();
    const description = (name: string): string => tools.find((tool) => tool.name === name)?.description ?? '';
    expect(description('create_sandbox')).toContain('300 seconds');
    expect(description('create_sandbox')).toContain('bills while it runs');
    expect(description('run_command')).toContain('takes more than about a minute in the background');
    expect(description('delete_sandbox')).toContain('files are lost');
    expect(description('snapshot_sandbox')).toContain('not its memory or running processes');
    expect(description('snapshot_sandbox')).toContain('bills by its size while it is stored');
    expect(description('create_sandbox')).toContain('With image');
    expect(JSON.stringify(tools)).not.toMatch(/[\u2013\u2014]/); // no en or em dashes
  });

  it('keeps its version with the package', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it('lists in the README the hints each tool serves', async () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('\n');
    const HINTS: Record<string, [string, boolean]> = {
      'read-only': ['readOnlyHint', true],
      destructive: ['destructiveHint', true],
      'not destructive': ['destructiveHint', false],
      idempotent: ['idempotentHint', true],
      'open world': ['openWorldHint', true],
    };
    const { tools } = await server.client.listTools();
    for (const tool of tools) {
      const row = readme.find((line) => line.startsWith(`| \`${tool.name}\` |`));
      const cell = row?.split('|').at(-2)?.trim() ?? '';
      const listed = Object.fromEntries(cell.split(', ').filter(Boolean).map((hint) => HINTS[hint] ?? [hint, 'unknown']));
      expect(listed, tool.name).toEqual(tool.annotations);
    }
  });
});

describe('results', () => {
  const server = useServer();

  it('a non-zero exit is a normal result', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    const result = await call('run_command', { sandbox_id: id, command: 'exit 3' });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ exit_code: 3, stdout: '', stderr: '' });
    const missing = await call('run_command', { sandbox_id: id, command: 'no-such-program' });
    expect(missing.isError).toBe(false);
    expect(missing.json).toMatchObject({ exit_code: 127, stderr: 'bash: line 1: no-such-program: command not found\n' });
  });

  it('a killed command says how it ended', async () => {
    const { fake, call } = server;
    fake.programs.set('hog', async () => ({ oomKilled: true }));
    const { id } = fake.addSandbox();
    const { json, isError } = await call('run_command', { sandbox_id: id, command: 'hog' });
    expect(isError).toBe(false);
    expect(json).toMatchObject({ exit_code: null, signal: 9, oom_killed: true });
  });

  it('a character split across two events arrives whole', async () => {
    const { fake, call } = server;
    fake.programs.set('split', async (ctx) => {
      const bytes = new TextEncoder().encode('é');
      ctx.stdout(bytes.subarray(0, 1));
      ctx.stdout(bytes.subarray(1));
      return 0;
    });
    const { id } = fake.addSandbox();
    expect((await call('run_command', { sandbox_id: id, command: 'split' })).json.stdout).toBe('é');
  });

  it('a command that ends inside a character shows that it did', async () => {
    const { fake, call } = server;
    fake.programs.set('cutoff', async (ctx) => {
      ctx.stdout('ok ');
      ctx.stdout(new TextEncoder().encode('é').subarray(0, 1));
      return 0;
    });
    const { id } = fake.addSandbox();
    expect((await call('run_command', { sandbox_id: id, command: 'cutoff' })).json.stdout).toBe('ok \uFFFD');
  });
});

describe('max_output_chars', () => {
  const server = useServer();

  const run = async (text: string, max?: number): Promise<string> => {
    const { fake, call } = server;
    fake.programs.set('print', printing(text));
    const { id } = fake.addSandbox();
    const args = { sandbox_id: id, command: 'print', ...(max === undefined ? {} : { max_output_chars: max }) };
    return (await call('run_command', args)).json.stdout as string;
  };

  it('keeps the start and the end of a long output, and says it cut', async () => {
    const text = `START${'x'.repeat(1000)}END`;
    expect(await run(text, 100)).toBe(`START${'x'.repeat(45)}\n[... 908 characters cut ...]\n${'x'.repeat(47)}END`);
  });

  it('defaults to 30,000 characters', async () => {
    const output = await run(`${'a'.repeat(20_000)}${'b'.repeat(20_000)}`);
    expect(output).toBe(`${'a'.repeat(15_000)}\n[... 10000 characters cut ...]\n${'b'.repeat(15_000)}`);
  });

  it('leaves alone an output that fits, down to the last character', async () => {
    expect(await run('z'.repeat(100), 100)).toBe('z'.repeat(100));
    expect(await run('z'.repeat(101), 100)).toContain('[... 1 characters cut ...]');
  });

  it('holds to any number the caller sets up to the maximum, 0 and 1 too', async () => {
    expect(await run('abcdef', 0)).toBe('\n[... 6 characters cut ...]\n');
    expect(await run('abcdef', 1)).toBe('a\n[... 5 characters cut ...]\n');
    expect(await run('abcdef', 2)).toBe('a\n[... 4 characters cut ...]\nf');
    expect(await run('abcdef', 3)).toBe('ab\n[... 3 characters cut ...]\nf');
    expect(await run('a'.repeat(150_000), MAX_OUTPUT_CHARS)).toBe(`${'a'.repeat(50_000)}\n[... 50000 characters cut ...]\n${'a'.repeat(50_000)}`);
  });

  it('refuses a number past 100,000 before anything runs, and says so in the schema (report 09)', async () => {
    const { fake, call, client } = server;
    expect(MAX_OUTPUT_CHARS).toBe(100_000);
    const { tools } = await client.listTools();
    for (const name of ['run_command', 'command_output']) {
      const property = (tools.find((tool) => tool.name === name)?.inputSchema.properties ?? {}).max_output_chars as
        { maximum?: number; description?: string };
      expect(property.maximum, name).toBe(MAX_OUTPUT_CHARS);
      expect(property.description, name).toContain('up to 100,000');
    }
    const { id } = fake.addSandbox();
    for (const max of [MAX_OUTPUT_CHARS + 1, Number.MAX_SAFE_INTEGER]) {
      const ran = await call('run_command', { sandbox_id: id, command: 'print', max_output_chars: max });
      expect(ran.isError).toBe(true);
      expect(ran.text).toContain('max_output_chars');
      const read = await call('command_output', { sandbox_id: id, command_id: 'cmd_none', max_output_chars: max });
      expect(read.isError).toBe(true);
      expect(read.text).toContain('max_output_chars');
    }
    expect(fake.requestsTo('POST', /\/commands$/)).toHaveLength(0);
    expect(fake.requestsTo('GET', /\/commands\//)).toHaveLength(0);
  });

  it('counts across events, and gets the end right however the output arrives', async () => {
    const { fake, call } = server;
    fake.programs.set('lines', async (ctx) => {
      for (let i = 0; i < 2000; i++) ctx.stdout(`line ${i}\n`);
      return 0;
    });
    const { id } = fake.addSandbox();
    const { json } = await call('run_command', { sandbox_id: id, command: 'lines', max_output_chars: 40 });
    const kept = (json.stdout as string).split(/\n\[\.\.\. \d+ characters cut \.\.\.\]\n/);
    expect(kept).toHaveLength(2);
    expect(kept[0]).toBe('line 0\nline 1\nline 2');
    expect(kept[1]).toMatch(/line 1999\n$/);
    expect(kept[1]).toHaveLength(20);
  });

  it('never leaves half of a character at a cut', async () => {
    const output = await run('😀'.repeat(20), 10); // two UTF-16 units each, so 5 and 5 fall inside one at both edges
    expect(output).toBe(`${'😀'.repeat(2)}\n[... 32 characters cut ...]\n${'😀'.repeat(2)}`);
  });

  it('cuts each stream on its own', async () => {
    const { fake, call } = server;
    fake.programs.set('both', async (ctx) => {
      ctx.stdout('o'.repeat(50));
      ctx.stderr('e'.repeat(5));
      return 0;
    });
    const { id } = fake.addSandbox();
    const { json } = await call('run_command', { sandbox_id: id, command: 'both', max_output_chars: 10 });
    expect(json.stdout).toBe(`${'o'.repeat(5)}\n[... 40 characters cut ...]\n${'o'.repeat(5)}`);
    expect(json.stderr).toBe('e'.repeat(5));
  });

  it('command_output cuts the same way', async () => {
    const { fake, call } = server;
    fake.programs.set('print', printing('a'.repeat(100)));
    const { id } = fake.addSandbox();
    const started = await call('run_command', { sandbox_id: id, command: 'print', background: true });
    const args = { sandbox_id: id, command_id: started.json.command_id, wait_s: 5, max_output_chars: 10 };
    expect((await call('command_output', args)).json.stdout).toBe(`${'a'.repeat(5)}\n[... 90 characters cut ...]\n${'a'.repeat(5)}`);
  });
});

describe('command_output on a running command', () => {
  const server = useServer();

  const start = async (command: string, program?: Program): Promise<{ sandbox_id: string; command_id: string }> => {
    const { fake, call } = server;
    if (program !== undefined) fake.programs.set(command, program);
    const sandbox_id = fake.addSandbox().id;
    const started = await call('run_command', { sandbox_id, command, background: true });
    return { sandbox_id, command_id: started.json.command_id };
  };

  const fakeCommand = () => [...server.fake.only().commands.values()][0];

  it('with wait_s 0 returns what it has printed so far', async () => {
    const ids = await start('serve', running('listening on 3000\n'));
    const before = Date.now();
    const { json, isError } = await server.call('command_output', ids);
    expect(isError).toBe(false);
    expect(json).toEqual({
      ...{ command_id: ids.command_id },
      state: 'running',
      exit_code: null,
      signal: null,
      oom_killed: false,
      stdout: 'listening on 3000\n',
      stderr: '',
    });
    expect(Date.now() - before).toBeLessThan(2000);
  });

  it('reads from the first event every time', async () => {
    const ids = await start('serve', running('one\n'));
    await server.call('command_output', ids);
    fakeCommand()?.emit('stdout', { data: Buffer.from('two\n').toString('base64'), ts: Date.now() });
    expect((await server.call('command_output', ids)).json.stdout).toBe('one\ntwo\n');
  });

  it('with wait_s 0 still catches output that takes a moment to arrive', async () => {
    // What a real stream does: `started` at once, the replay a little later. A read that stopped at 0 would miss it.
    const ids = await start('slow', async (ctx) => {
      await sleep(300);
      ctx.stdout('late\n');
      await ctx.killed;
      return 0;
    });
    expect((await server.call('command_output', ids)).json).toMatchObject({ state: 'running', stdout: 'late\n' });
  });

  it('leaves no stream open after it returns', async () => {
    const ids = await start('serve', running('hi\n'));
    await server.call('command_output', ids);
    await eventually(() => fakeCommand()?.listeners.size === 0, 500); // at once: the idle timeout is 2 s
    await sleep(2500); // a stream only abandoned would reattach by now, and go on reattaching
    expect(server.fake.requestsTo('GET', /\/events$/)).toHaveLength(1);
    expect(fakeCommand()?.listeners.size).toBe(0);
    expect(fakeCommand()?.exited).toBe(false);
  });

  it('waits up to wait_s, then returns what it has and closes the stream', async () => {
    const ids = await start('serve', running('hi\n'));
    const before = Date.now();
    const { json } = await server.call('command_output', { ...ids, wait_s: 2 });
    expect(Date.now() - before).toBeGreaterThanOrEqual(1900);
    expect(json).toMatchObject({ state: 'running', exit_code: null, stdout: 'hi\n' });
    await eventually(() => fakeCommand()?.listeners.size === 0, 500);
  });

  it('returns at the exit when that comes first', async () => {
    const ids = await start('short', async (ctx) => {
      ctx.stdout('a\n');
      await sleep(200);
      ctx.stderr('b\n');
      return 4;
    });
    const before = Date.now();
    const { json } = await server.call('command_output', { ...ids, wait_s: 60 });
    expect(Date.now() - before).toBeLessThan(5000);
    expect(json).toMatchObject({ state: 'exited', exit_code: 4, stdout: 'a\n', stderr: 'b\n' });
  });

  it('holds back a character still half arrived when the read stops', async () => {
    const ids = await start('half', async (ctx) => {
      ctx.stdout('ok ');
      ctx.stdout(new TextEncoder().encode('é').subarray(0, 1));
      await ctx.killed;
      return 0;
    });
    expect((await server.call('command_output', ids)).json.stdout).toBe('ok ');
  });

  it('says when the read ran out of time with output still arriving, and counts only what it read', async () => {
    // The answers reach the server at 64 KB/s, in 1 KB pieces as a network delivers them: a replay slower than the read.
    const slow: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      const reader = response.body?.getReader();
      if (reader === undefined) return response;
      let rest: Uint8Array = new Uint8Array(0);
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (rest.length === 0) {
            const { done, value } = await reader.read();
            if (done) return controller.close();
            rest = value;
          }
          await sleep(16);
          controller.enqueue(rest.subarray(0, 1024));
          rest = rest.subarray(1024);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(body, { status: response.status, headers: response.headers });
    };
    const ids = await start('build', async (ctx) => {
      for (let i = 1; i <= 5000; i++) ctx.stdout(`line ${i}\n`);
      await ctx.killed;
      return 0;
    });
    const read = await (await server.connect({ fetch: slow }))('command_output', { ...ids, max_output_chars: 100 });
    expect(read.json.state).toBe('running');
    expect(read.json.stdout).not.toContain('line 5000\n'); // the tail it holds is not the latest output
    expect(read.json.stdout).toMatch(/\n\[\.\.\. \d+ characters cut from the output read so far \.\.\.\]\n/);
    expect(read.json.note).toBe(
      'The read ran out of time while output was still arriving, so stdout and stderr may end before the latest ' +
        'output. Call again with a larger wait_s to read further.',
    );
    // The same command read at full speed: the replay ends well before the second is up, so the result is whole.
    const whole = await server.call('command_output', { ...ids, max_output_chars: 100 });
    expect(whole.json.stdout).toMatch(/\n\[\.\.\. \d+ characters cut \.\.\.\]\n[^]*line 5000\n$/);
    expect(whole.json.note).toBeUndefined();
  });

  it('copes with a wait longer than any timer', async () => {
    const program: Program = async (ctx) => {
      await sleep(300);
      ctx.stdout('done\n');
      return 0;
    };
    for (const wait_s of [4_000_000, 10_000_000]) {
      // Past 2^31 ms a Node timer fires at once, and past 2^32 ms AbortSignal.timeout throws.
      const ids = await start(`short-${wait_s}`, program);
      const { json, isError } = await server.call('command_output', { ...ids, wait_s });
      expect(isError).toBe(false);
      expect(json).toMatchObject({ state: 'exited', stdout: 'done\n' });
    }
  });
});

describe('command_output on an exited command', () => {
  const server = useServer();

  it('reads to the exit, however long the replay takes', async () => {
    const { fake, connect } = server;
    const { id } = fake.addSandbox();
    const call = await connect({ streamIdleTimeoutMs: 1500 });
    const started = await call('run_command', { sandbox_id: id, command: 'echo hi', background: true });
    const command = [...fake.only().commands.values()][0];
    await eventually(() => command?.exited === true);
    // The first attach stalls past the catch-up second, as a long replay does. Stopping there would lose the exit.
    command?.faults.push({ kind: 'stall', afterEvents: 1 });
    const { json } = await call('command_output', { sandbox_id: id, command_id: started.json.command_id });
    expect(json).toMatchObject({ state: 'exited', exit_code: 0, stdout: 'hi\n' });
  });
});

describe('open_port and the ports already open', () => {
  const server = useServer();

  it('keeps them, each as it was, and sends only what the API takes', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    await call('open_port', { sandbox_id: sandbox.id, port: 8000, public: true });
    await call('open_port', { sandbox_id: sandbox.id, port: 8001 });
    const { json } = await call('open_port', { sandbox_id: sandbox.id, port: 8002 });
    expect(json.port).toBe(8002);
    expect(sandbox.ports.map((p) => [p.port, p.public])).toEqual([
      [8000, true],
      [8001, false],
      [8002, false],
    ]);
    const last = fake.requestsTo('PATCH', /^\/v1\/sandboxes\/[^/]+$/).at(-1);
    expect(JSON.parse(last?.body.toString() ?? '')).toEqual({
      ports: [
        { port: 8000, public: true },
        { port: 8001, public: false },
        { port: 8002, public: false },
      ],
    });
  });

  it('returns the entry of a port already open and changes nothing', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const first = await call('open_port', { sandbox_id: sandbox.id, port: 8000 });
    const again = await call('open_port', { sandbox_id: sandbox.id, port: 8000 });
    expect(again.json).toEqual(first.json);
    expect(again.json.port_token).toBeTruthy();
    expect(fake.requestsTo('PATCH', /^\/v1\/sandboxes\/[^/]+$/)).toHaveLength(1);
  });

  it('keeps every port when a model opens several at once', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const ports = [8000, 8001, 8002, 8003, 8004];
    const answers = await Promise.all(ports.map((port) => call('open_port', { sandbox_id: sandbox.id, port })));
    expect(answers.map((answer) => answer.isError)).toEqual(ports.map(() => false));
    expect(sandbox.ports.map((p) => p.port).sort()).toEqual(ports);
  });

  it('a refused update does not stop the next one', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    fake.inject('PATCH', /^\/v1\/sandboxes\//, 400, '{"error":{"type":"invalid_request_error","code":"unsupported_parameter","message":"Preview ports aren\'t available.","param":"ports"}}');
    const refused = await call('open_port', { sandbox_id: sandbox.id, port: 8000 });
    expect(refused).toMatchObject({ isError: true, text: 'unsupported_parameter: Preview ports aren\'t available.' });
    expect((await call('open_port', { sandbox_id: sandbox.id, port: 8000 })).isError).toBe(false);
  });
});

describe('errors', () => {
  const server = useServer();

  it('a call the API refuses is a tool error with its code', async () => {
    const { fake, call } = server;
    const paused = fake.addSandbox({}, 'paused');
    expect(await call('run_command', { sandbox_id: paused.id, command: 'true' })).toMatchObject({
      isError: true,
      text: 'sandbox_paused: The sandbox is paused. Resume it first.',
    });
    expect(await call('get_sandbox', { sandbox_id: 'sbx_nope' })).toMatchObject({
      isError: true,
      text: 'sandbox_not_found: No such sandbox.',
    });
    const stopped = fake.addSandbox({}, 'stopped');
    expect(await call('read_file', { sandbox_id: stopped.id, path: '/tmp/x' })).toMatchObject({
      isError: true,
      text: 'sandbox_not_running: The sandbox is stopped.',
    });
    const running = fake.addSandbox();
    expect(await call('read_file', { sandbox_id: running.id, path: '/no/such/file' })).toMatchObject({
      isError: true,
      text: 'file_not_found: No such file.',
    });
    expect(await call('command_output', { sandbox_id: running.id, command_id: 'cmd_nope' })).toMatchObject({
      isError: true,
      text: 'command_not_found: No such command.',
    });
  });

  it('a sandbox that does not reach running is a tool error', async () => {
    const { fake, call } = server;
    fake.nextCreate = { state: 'starting', polls: 1, to: { state: 'stopped', endReason: 'failed' } };
    const { isError, text } = await call('create_sandbox');
    expect(isError).toBe(true);
    expect(text).toMatch(/^sandbox_not_running: Sandbox sbx_\w+ is stopped \(end_reason failed\), not running\.$/);
  });

  it('an error event on a stream is a tool error', async () => {
    const { fake, call } = server;
    fake.commandFaults.set('echo hi', [{ kind: 'error', afterEvents: 1, code: 'backend_error', message: 'The sandbox failed this call.' }]);
    const { id } = fake.addSandbox();
    expect(await call('run_command', { sandbox_id: id, command: 'echo hi' })).toMatchObject({
      isError: true,
      text: 'backend_error: The sandbox failed this call.',
    });
  });

  it('an error with no code still says what happened', async () => {
    const { fake, call } = server;
    fake.inject('GET', /^\/v1\/sandboxes\//, 418, 'a proxy in the way');
    expect(await call('get_sandbox', { sandbox_id: 'sbx_x' })).toMatchObject({ isError: true, text: 'keln_error: a proxy in the way' });
  });

  it('an API that cannot be reached is a tool error', async () => {
    const call = await server.connect({ baseUrl: 'http://127.0.0.1:1', maxRetries: 0 });
    const { isError, text } = await call('get_sandbox', { sandbox_id: 'sbx_x' });
    expect(isError).toBe(true);
    expect(text).toMatch(/^keln_error: Could not reach the Keln Sandbox API/);
  });

  it('anything else is a generic failure with no internals, and goes to the log', async () => {
    const { fake, call } = server;
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const sandbox = fake.addSandbox();
      fake.inject('GET', /\/files\/list$/, 200, '{}'); // a list with no `data` makes an unexpected error inside the server: a TypeError
      expect(await call('list_files', { sandbox_id: sandbox.id, path: '/tmp' })).toEqual({
        isError: true,
        text: 'Something went wrong. Please try again.',
        json: undefined,
        content: [{ type: 'text', text: 'Something went wrong. Please try again.' }],
        structured: undefined,
      });
      expect(String(log.mock.calls[0]?.[0])).toContain('TypeError');
    } finally {
      log.mockRestore();
    }
  });

  it('bad input is refused by the schema, before any request', async () => {
    const { fake, call } = server;
    const before = fake.requests.length;
    const wrong = await call('get_sandbox', { sandbox_id: 7 });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain('Input validation error');
    const unknown = await call('run_command', { sandbox_id: 'sbx_x', command: 'true', timeout: 5 });
    expect(unknown.isError).toBe(true); // a misspelled timeout_s must not run with no timeout
    expect(unknown.text).toContain('timeout');
    const strictNetwork = await call('create_sandbox', { network: { internet: false, denied: ['a.example'] } });
    expect(strictNetwork.isError).toBe(true); // nor a misspelled deny list drop silently
    expect(fake.requests.length).toBe(before);
  });

  it('refuses stdin on a foreground command, which nothing could ever write to', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    const refused = await call('run_command', { sandbox_id: id, command: 'cat', stdin: true });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Set background to true to use stdin.');
    expect(fake.commandBodies()).toEqual([]);
  });
});

describe('the API key', () => {
  const server = useServer();

  it('never appears in a result, an error or a log, through every tool', async () => {
    const { fake, call } = server;
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      fake.programs.set('leak', printing(`key=${FAKE_KEY}\n`));
      const created = await call('create_sandbox', { metadata: { a: 'b' } });
      const sandbox_id = created.json.id as string;
      const answers = [created];
      const command = await call('run_command', { sandbox_id, command: 'sleep infinity', background: true });
      const command_id = command.json.command_id as string;
      answers.push(
        command,
        await call('list_sandboxes'),
        await call('get_sandbox', { sandbox_id }),
        await call('set_sandbox_timeout', { sandbox_id, timeout_s: 600 }),
        await call('write_file', { sandbox_id, path: '/tmp/key', content: FAKE_KEY }),
        await call('read_file', { sandbox_id, path: '/tmp/key' }),
        await call('list_files', { sandbox_id, path: '/tmp' }),
        await call('open_port', { sandbox_id, port: 3000 }),
        await call('run_command', { sandbox_id, command: 'leak' }),
        await call('command_output', { sandbox_id, command_id }),
        await call('send_stdin', { sandbox_id, command_id, close: true }),
        await call('kill_command', { sandbox_id, command_id }),
        await call('pause_sandbox', { sandbox_id }),
        await call('run_command', { sandbox_id, command: 'true' }), // refused: paused
        await call('resume_sandbox', { sandbox_id }),
        await call('delete_sandbox', { sandbox_id }),
      );

      const body = JSON.stringify({ error: { type: 'api_error', code: 'backend_error', message: `the key ${FAKE_KEY} failed` } });
      fake.inject('GET', /^\/v1\/sandboxes\/sbx_echo$/, 400, body);
      answers.push(await call('get_sandbox', { sandbox_id: 'sbx_echo' }));
      fake.inject('GET', /^\/v1\/sandboxes\/sbx_proxy$/, 418, `Authorization: Bearer ${FAKE_KEY}`);
      answers.push(await call('get_sandbox', { sandbox_id: 'sbx_proxy' }));

      const get = vi.spyOn(Sandboxes.prototype, 'get').mockRejectedValueOnce(new Error(`socket said ${FAKE_KEY}`));
      answers.push(await call('get_sandbox', { sandbox_id: 'sbx_any' }));
      get.mockRestore();

      const unreachable = await server.connect({ baseUrl: 'http://127.0.0.1:1', maxRetries: 0 });
      answers.push(await unreachable('get_sandbox', { sandbox_id: 'sbx_x' }));

      expect(answers.map((answer) => answer.text).join('\n')).not.toContain(FAKE_KEY);
      // Structured results and every content block are cleaned too.
      expect(JSON.stringify(answers.map((answer) => [answer.content, answer.structured]))).not.toContain(FAKE_KEY);
      expect(answers.filter((answer) => answer.isError).length).toBeGreaterThanOrEqual(5);
      expect(answers.some((answer) => answer.text.includes('[redacted]'))).toBe(true); // the raw error did carry the key, so the cleaning had something to remove
      expect(log).toHaveBeenCalled();
      const logged = [...log.mock.calls, ...stderr.mock.calls, ...stdout.mock.calls].flat().map(String).join('\n');
      expect(logged).not.toContain(FAKE_KEY);
    } finally {
      log.mockRestore();
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });
});

describe('the rest of the contract', () => {
  const server = useServer();

  it('every request carries the SDK and the MCP server in its User-Agent', async () => {
    const { fake, call } = server;
    const created = await call('create_sandbox');
    await call('run_command', { sandbox_id: created.json.id, command: 'echo hi' });
    await call('write_file', { sandbox_id: created.json.id, path: '/tmp/a', content: 'a' });
    expect(fake.requests.length).toBeGreaterThanOrEqual(5);
    const agents = new Set(fake.requests.map((request) => request.headers['user-agent']));
    expect([...agents]).toEqual([`keln-sdk-typescript/${SDK_VERSION} keln-mcp/${VERSION}`]);
  });

  it('a client that cancels a call ends the wait, closes the stream and leaves the command running', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const controller = new AbortController();
    const pending = call('run_command', { sandbox_id: sandbox.id, command: 'sleep infinity' }, controller.signal);
    await eventually(() => sandbox.commands.size === 1);
    const command = [...sandbox.commands.values()][0];
    await eventually(() => command?.listeners.size === 1);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await eventually(() => command?.listeners.size === 0);
    expect(command?.exited).toBe(false);
  });
});

describe('images and structured results', () => {
  const server = useServer();
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

  it('knows an image by its first bytes, and nothing else as one', () => {
    expect(imageType(PNG)).toBe('image/png');
    expect(imageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('image/jpeg');
    expect(imageType(new TextEncoder().encode('GIF89a......'))).toBe('image/gif');
    expect(imageType(new TextEncoder().encode('RIFF....WEBPVP8 '))).toBe('image/webp');
    expect(imageType(new TextEncoder().encode('RIFF....WAVEfmt '))).toBeUndefined();
    expect(imageType(new TextEncoder().encode('print("hi")\n'))).toBeUndefined();
    expect(imageType(PNG.slice(0, 4))).toBeUndefined();
  });

  it('read_file shows an image inline, and still gives base64 when asked', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    sandbox.files.set('/home/user/chart.png', PNG);
    const shown = await call('read_file', { sandbox_id: sandbox.id, path: '/home/user/chart.png' });
    expect(shown.isError).toBe(false);
    expect(shown.content).toEqual([
      { type: 'text', text: `/home/user/chart.png: image/png, ${PNG.length} bytes.` },
      { type: 'image', data: Buffer.from(PNG).toString('base64'), mimeType: 'image/png' },
    ]);
    const raw = await call('read_file', { sandbox_id: sandbox.id, path: '/home/user/chart.png', encoding: 'base64' });
    expect(raw.text).toBe(Buffer.from(PNG).toString('base64'));
  });

  it('read_file refuses an image over 5 MB inline, with what to do instead', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(PNG);
    sandbox.files.set('/tmp/big.png', big);
    const result = await call('read_file', { sandbox_id: sandbox.id, path: '/tmp/big.png' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^image_too_large: \/tmp\/big\.png is an image larger than 5 MB/);
  });

  it('an object or a list also comes back structured; text stays text', async () => {
    const { fake, call } = server;
    const created = await call('create_sandbox');
    expect(created.structured).toEqual(created.json);
    const listed = await call('list_sandboxes');
    expect(listed.structured).toEqual({ items: listed.json });
    const sandbox = fake.addSandbox();
    sandbox.files.set('/tmp/a.txt', new TextEncoder().encode('hello'));
    const read = await call('read_file', { sandbox_id: sandbox.id, path: '/tmp/a.txt' });
    expect(read.text).toBe('hello');
    expect(read.structured).toBeUndefined();
  });
});
