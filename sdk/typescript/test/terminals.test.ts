import { describe, expect, it } from 'vitest';
import { KelnApiError, KelnConnectionError, Terminal } from '../src/index.js';
import { errorBody, type FakeTerminal, type Program } from './fake-keln.js';
import { collect, eventually, failure, text, useFake, within } from './helpers.js';

const ctx = useFake();

const outputText = (chunks: Uint8Array[]): string => text(Buffer.concat(chunks));

/** Prints what it reads, a line at a time, until the line `exit <n>`. */
const shell: Program = async (c) => {
  for await (const chunk of c.stdin) {
    const line = new TextDecoder().decode(chunk).trim();
    const exit = /^exit (\d+)$/.exec(line);
    if (exit) return Number(exit[1]);
    c.stdout(`> ${line}\n`);
  }
  return 0;
};

describe('sandbox.terminals', () => {
  it('create sends its fields, and carries the API’s as attributes', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    fakeSandbox.dirs.add('/srv');
    const terminal = await sandbox.terminals.create({ command: 'top', cwd: '/srv', env: { A: '1' }, cols: 100, rows: 40 });
    expect(terminal).toBeInstanceOf(Terminal);
    expect(terminal).toMatchObject({ object: 'terminal', sandboxId: sandbox.id, state: 'running', cols: 100, rows: 40, exitCode: null, endedAt: null });
    expect(terminal.id).toMatch(/^term_/);
    expect(terminal.createdAt).toBeTypeOf('number');
    expect(terminal.raw.cols).toBe(100);
    expect(JSON.parse(ctx.fake.requestsTo('POST', /\/terminals$/)[0]!.body.toString())).toEqual({
      command: 'top',
      cwd: '/srv',
      env: { A: '1' },
      cols: 100,
      rows: 40,
    });
  });

  it('create takes argv, or nothing for a login shell', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.terminals.create({ argv: ['python3', '-q'] });
    await sandbox.terminals.create();
    expect(ctx.fake.requestsTo('POST', /\/terminals$/).map((r) => JSON.parse(r.body.toString()))).toEqual([{ argv: ['python3', '-q'] }, {}]);
  });

  it('get and list find them, oldest first', async () => {
    const { sandbox } = await ctx.sandbox();
    const first = await sandbox.terminals.create();
    const second = await sandbox.terminals.create();
    expect((await sandbox.terminals.get(first.id)).id).toBe(first.id);
    expect((await sandbox.terminals.list()).map((t) => t.id)).toEqual([first.id, second.id]);
    expect(await failure(sandbox.terminals.get('term_nope'))).toMatchObject({ status: 404, code: 'terminal_not_found' });
  });

  it('resize, refresh and kill update the object', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create({ command: 'sleep infinity' });
    const socket = await terminal.attach();
    expect(await terminal.resize(120, 50)).toBe(terminal);
    expect(terminal).toMatchObject({ cols: 120, rows: 50 });
    expect(JSON.parse(ctx.fake.requestsTo('POST', /\/resize$/)[0]!.body.toString())).toEqual({ cols: 120, rows: 50 });
    expect(await terminal.kill()).toBe(terminal);
    await collect(socket);
    expect(await terminal.refresh()).toBe(terminal);
    expect(terminal).toMatchObject({ state: 'exited', exitCode: 137 });
    expect(terminal.endedAt).toBeTypeOf('number');
    await terminal.kill(); // ending an exited terminal changes nothing
  });

  it('a new field or state is reachable', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create();
    const path = new RegExp(`/terminals/${terminal.id}$`);
    ctx.fake.inject('GET', path, 200, JSON.stringify({ ...terminal.raw, state: 'detached', title: 'vim' }));
    await terminal.refresh();
    expect(terminal.state).toBe('detached');
    expect(terminal.raw.title).toBe('vim');
  });
});

describe('terminal.attach', () => {
  it('sends the key and the User-Agent, and frames both ways as the contract says', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('shell', shell);
    const terminal = await sandbox.terminals.create({ command: 'shell' });
    const socket = await terminal.attach();
    const upgrade = ctx.fake.requestsTo('WS', /\/ws$/)[0];
    expect(upgrade?.path).toBe(`/v1/sandboxes/${sandbox.id}/terminals/${terminal.id}/ws`);
    expect(upgrade?.headers.authorization).toBe('Bearer test-key');
    expect(upgrade?.headers['user-agent']).toMatch(/^keln-sdk-typescript\//);
    await socket.resize(132, 43);
    await socket.send('one\n');
    await socket.send(new TextEncoder().encode('exit 7\n'));
    const output = await collect(socket);
    expect(outputText(output)).toBe('> one\n');
    expect(socket.exitCode).toBe(7);
    expect(fakeSandbox.terminals.get(terminal.id)?.resizes).toEqual([[132, 43]]);
  });

  it('keeps output that arrives right after the upgrade', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('banner', async (c) => {
      c.stdout('hello\n');
      return 0;
    });
    const terminal = await sandbox.terminals.create({ command: 'banner' });
    const socket = await terminal.attach();
    expect(outputText(await collect(socket))).toBe('hello\n');
    expect(socket.exitCode).toBe(0);
  });

  it('reads the exit code from the close when no exit frame came', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.terminalExitFrame = false;
    ctx.fake.programs.set('three', async () => 3);
    const socket = await (await sandbox.terminals.create({ command: 'three' })).attach();
    await collect(socket);
    expect(socket.exitCode).toBe(3);
  });

  it('ends after the exit frame even when the server does not close the socket', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.terminalCloseAfterExit = false;
    ctx.fake.programs.set('two', async () => 2);
    const socket = await (await sandbox.terminals.create({ command: 'two' })).attach();
    expect(await within(2000, collect(socket))).toEqual([]);
    expect(socket.exitCode).toBe(2);
  });

  it('skips text frames and opcodes it does not know', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.fake.programs.set('odd', async (c) => {
      await gate;
      c.stdout('real\n');
      return 0;
    });
    const terminal = await sandbox.terminals.create({ command: 'odd' });
    const socket = await terminal.attach();
    const fakeTerminal = fakeSandbox.terminals.get(terminal.id) as FakeTerminal;
    fakeTerminal.socket?.send('text frame');
    fakeTerminal.socket?.send('\u0000a text frame that starts like output');
    fakeTerminal.socket?.send(Buffer.from([0x7f, 1, 2, 3]));
    fakeTerminal.socket?.send(Buffer.from([0x03, 1])); // an exit frame too short to hold a code
    release();
    expect(outputText(await collect(socket))).toBe('real\n');
    expect(socket.exitCode).toBe(0);
  });

  it('close ends the iteration without an error, and the program keeps running', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('shell', shell);
    const terminal = await sandbox.terminals.create({ command: 'shell' });
    const socket = await terminal.attach();
    const reading = collect(socket);
    await socket.close();
    expect(await reading).toEqual([]);
    expect(socket.exitCode).toBeUndefined();
    expect(fakeSandbox.terminals.get(terminal.id)?.exited).toBe(false);
    await socket.close(); // closing a closed socket changes nothing
  });

  it('raises KelnConnectionError for a write to a closed socket', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('shell', shell);
    const socket = await (await sandbox.terminals.create({ command: 'shell' })).attach();
    await socket.close();
    expect(await failure(socket.send('late'))).toBeInstanceOf(KelnConnectionError);
    expect(await failure(socket.resize(90, 30))).toBeInstanceOf(KelnConnectionError);
  });

  it('raises KelnConnectionError for a dropped socket, and it can be attached again', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('shell', shell);
    const terminal = await sandbox.terminals.create({ command: 'shell' });
    const fakeTerminal = fakeSandbox.terminals.get(terminal.id) as FakeTerminal;
    const first = await terminal.attach();
    await first.send('before\n');
    const reading = collect(first);
    await new Promise((resolve) => setTimeout(resolve, 20));
    ctx.fake.dropTerminalSocket(fakeTerminal);
    expect(await failure(reading)).toBeInstanceOf(KelnConnectionError);
    expect(first.exitCode).toBeUndefined();
    const second = await terminal.attach();
    await second.send('exit 5\n');
    await collect(second);
    expect(second.exitCode).toBe(5);
    expect(fakeTerminal.attaches).toBe(2);
  });

  it('delivers what arrived before a drop, then raises', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('shell', shell);
    const terminal = await sandbox.terminals.create({ command: 'shell' });
    const socket = await terminal.attach();
    await socket.send('hello\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    ctx.fake.dropTerminalSocket(fakeSandbox.terminals.get(terminal.id) as FakeTerminal);
    const seen: Uint8Array[] = [];
    const error = await failure(
      (async () => {
        for await (const chunk of socket) seen.push(chunk);
      })(),
    );
    expect(outputText(seen)).toBe('> hello\n');
    expect(error).toBeInstanceOf(KelnConnectionError);
  });

  it('raises the API’s whole error for a refused upgrade', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create();
    const body = errorBody(403, 'account_suspended', 'The account is suspended.');
    ctx.fake.inject('WS', /\/ws$/, 403, body);
    const error = (await failure(terminal.attach())) as KelnApiError;
    expect(error).toBeInstanceOf(KelnApiError);
    expect(error).toMatchObject({ status: 403, code: 'account_suspended', message: 'The account is suspended.' });
    expect(ctx.fake.requestsTo('WS', /\/ws$/)).toHaveLength(1);
  });

  it('retries an upgrade the API refuses for now, as a read', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create();
    ctx.fake.inject('WS', /\/ws$/, 429, errorBody(429, 'too_many_streams', 'Close one.'), 2, { 'retry-after': '1' });
    const socket = await terminal.attach();
    expect(ctx.fake.requestsTo('WS', /\/ws$/)).toHaveLength(3);
    await socket.close();
  });

  it('gives up on the upgrade after maxRetries, with the retryAfter', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await (await ctx.keln({ maxRetries: 1 }).sandboxes.get(sandbox.id)).terminals.create();
    ctx.fake.inject('WS', /\/ws$/, 503, errorBody(503, 'temporarily_unavailable', 'Later.'), 5, { 'retry-after': '1' });
    expect(await failure(terminal.attach())).toMatchObject({ status: 503, retryAfter: 1 });
    expect(ctx.fake.requestsTo('WS', /\/ws$/)).toHaveLength(2);
  });

  it('raises KelnConnectionError when nothing answers the upgrade', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create();
    await ctx.fake.stop();
    const error = await failure(within(3000, terminal.attach()));
    expect(error).toBeInstanceOf(KelnConnectionError);
    await ctx.fake.start();
  });

  it('a terminal that exited refuses an attach with the API’s code', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create({ command: 'exit 0' });
    await collect(await terminal.attach());
    expect(await failure(terminal.attach())).toMatchObject({ status: 409, code: 'command_exited' });
  });

  it('loses nothing to a reader that falls behind', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    const count = 5000;
    ctx.fake.programs.set('flood', async (c) => {
      for (let i = 0; i < count; i++) c.stdout(`${i}\n`);
      return 9;
    });
    const terminal = await sandbox.terminals.create({ command: 'flood' });
    const socket = await terminal.attach();
    await eventually(() => fakeSandbox.terminals.get(terminal.id)?.exited === true);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the reader sits idle while the frames arrive
    const output = outputText(await collect(socket));
    expect(output.split('\n').length - 1).toBe(count);
    expect(socket.exitCode).toBe(9);
  });

  it('stops reading for a reader that falls behind, then catches up', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    const frame = new Uint8Array(64 * 1024).fill(0x61);
    const count = 2000;
    ctx.fake.programs.set('flood', async (c) => {
      for (let i = 0; i < count; i++) c.stdout(frame);
      return 0;
    });
    const terminal = await sandbox.terminals.create({ command: 'flood' });
    const socket = await terminal.attach();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fakeSandbox.terminals.get(terminal.id)?.socket?.bufferedAmount).toBeGreaterThan(0); // it waits on the server's side
    const output = await collect(socket);
    expect(output.reduce((n, chunk) => n + chunk.length, 0)).toBe(count * frame.length);
    expect(socket.exitCode).toBe(0);
  }, 30_000);

  it('holds no limit of its own on a frame', async () => {
    const { sandbox } = await ctx.sandbox();
    const size = 101 * 1024 * 1024; // past the `ws` package's default of 100 MiB
    ctx.fake.programs.set('huge', async (c) => {
      c.stdout(new Uint8Array(size));
      return 0;
    });
    const terminal = await sandbox.terminals.create({ command: 'huge' });
    const socket = await terminal.attach();
    const output = await collect(socket);
    expect(output.reduce((n, chunk) => n + chunk.length, 0)).toBe(size);
    expect(socket.exitCode).toBe(0);
  }, 30_000);
});
