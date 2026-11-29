import { describe, expect, it } from 'vitest';
import { Command, KelnApiError, KelnConnectionError, type CommandEvent } from '../src/index.js';
import { errorBody, type Program } from './fake-keln.js';
import { collect, eventually, failure, text, useFake } from './helpers.js';

const ctx = useFake();

const lines =
  (out: string[], err: string[] = [], code = 0): Program =>
  async (c) => {
    for (const line of out) c.stdout(line);
    for (const line of err) c.stderr(line);
    return code;
  };

/** The output of a list of events, as text. */
function outputOf(events: CommandEvent[]): string {
  return events.flatMap((e) => (e.type === 'stdout' ? [text(e.data)] : [])).join('');
}

describe('commands.run', () => {
  it('returns the result, and a non-zero exit is a result', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('build', lines(['compiling\n', 'done\n'], ['warning: x\n'], 3));
    const result = await sandbox.commands.run('build');
    expect(result).toEqual({
      id: [...fakeSandbox.commands.keys()][0],
      exitCode: 3,
      stdout: 'compiling\ndone\n',
      stderr: 'warning: x\n',
      exitSignal: null,
      oomKilled: false,
    });
    expect((await sandbox.commands.run('nosuchprogram')).exitCode).toBe(127);
  });

  it('reports a signal and a memory kill as the API does', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('term', async () => ({ signal: 15 }));
    ctx.fake.programs.set('oom', async () => ({ oomKilled: true }));
    expect(await sandbox.commands.run('term')).toMatchObject({ exitCode: null, exitSignal: 15, oomKilled: false });
    expect(await sandbox.commands.run('oom')).toMatchObject({ exitCode: null, exitSignal: 9, oomKilled: true });
  });

  it('keeps a multi-byte character split across events', async () => {
    const { sandbox } = await ctx.sandbox();
    const bytes = new TextEncoder().encode('héllo wörld\n');
    ctx.fake.programs.set('utf8', async (c) => {
      c.stdout(bytes.slice(0, 2));
      c.stdout(bytes.slice(2));
      return 0;
    });
    expect((await sandbox.commands.run('utf8')).stdout).toBe('héllo wörld\n');
  });

  it('takes a program and its arguments as an array', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('ls -l /tmp', lines(['total 0\n']));
    expect((await sandbox.commands.run(['ls', '-l', '/tmp'])).stdout).toBe('total 0\n');
    expect(ctx.fake.commandBodies()).toEqual([{ argv: ['ls', '-l', '/tmp'] }]);
  });

  it('sends every option, and passes timeout_s through', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    fakeSandbox.dirs.add('/srv');
    ctx.fake.programs.set('show', async (c) => {
      c.stdout(`${c.cwd} ${c.user} ${c.env.GREETING}\n`);
      return 0;
    });
    const result = await sandbox.commands.run('show', { cwd: '/srv', env: { GREETING: 'hi' }, user: 'root', timeoutS: 30, stdin: true });
    expect(result.stdout).toBe('/srv root hi\n');
    expect(ctx.fake.commandBodies()).toEqual([{ command: 'show', cwd: '/srv', env: { GREETING: 'hi' }, user: 'root', timeout_s: 30, stdin: true }]);
  });

  it('raises the API’s error for a missing working directory', async () => {
    const { sandbox } = await ctx.sandbox();
    expect(await failure(sandbox.commands.run('pwd', { cwd: '/nope' }))).toMatchObject({ status: 400, code: 'invalid_parameter', param: 'cwd' });
  });

  it('hands output to the callbacks as it arrives, before the exit', async () => {
    const { sandbox } = await ctx.sandbox();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.fake.programs.set('slow', async (c) => {
      c.stdout('first\n');
      c.stderr('warn\n');
      await gate;
      c.stdout('second\n');
      return 0;
    });
    const out: string[] = [];
    const err: string[] = [];
    const running = sandbox.commands.run('slow', { onStdout: (t) => out.push(t), onStderr: (t) => err.push(t) });
    await eventually(() => out.length === 1 && err.length === 1);
    expect(out).toEqual(['first\n']);
    release();
    expect((await running).stdout).toBe('first\nsecond\n');
    expect(out).toEqual(['first\n', 'second\n']);
    expect(err).toEqual(['warn\n']);
  });

  it('gives the callbacks whole characters', async () => {
    const { sandbox } = await ctx.sandbox();
    const bytes = new TextEncoder().encode('é');
    ctx.fake.programs.set('split', async (c) => {
      c.stdout(bytes.slice(0, 1));
      c.stdout(bytes.slice(1));
      return 0;
    });
    const out: string[] = [];
    await sandbox.commands.run('split', { onStdout: (t) => out.push(t) });
    expect(out).toEqual(['é']);
  });

  it('holds no limit of its own on output', async () => {
    const { sandbox } = await ctx.sandbox();
    const line = `${'x'.repeat(16 * 1024 - 1)}\n`;
    const count = 2000; // 32 MiB
    ctx.fake.programs.set('flood', async (c) => {
      for (let i = 0; i < count; i++) c.stdout(line);
      return 0;
    });
    const result = await sandbox.commands.run('flood');
    expect(result.stdout.length).toBe(line.length * count);
  }, 30_000);
});

describe('commands.stream', () => {
  it('iterates started, stdout, stderr and exit, with their fields', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('both', lines(['out\n'], ['err\n'], 2));
    const events = await collect(sandbox.commands.stream('both'));
    expect(events.map((e) => e.type)).toEqual(['started', 'stdout', 'stderr', 'exit']);
    expect(events.map((e) => e.id)).toEqual(['1', '2', '3', '4']);
    const [started, out, err, exit] = events;
    if (started?.type !== 'started' || out?.type !== 'stdout' || err?.type !== 'stderr' || exit?.type !== 'exit') throw new Error('order');
    expect(started.commandId).toBe([...fakeSandbox.commands.keys()][0]);
    expect(started.pid).toBeTypeOf('number');
    expect(text(out.data)).toBe('out\n');
    expect(out.ts).toBeTypeOf('number');
    expect(text(err.data)).toBe('err\n');
    expect(exit).toMatchObject({ exitCode: 2, signal: null, oomKilled: false });
    expect(exit.raw.exit_code).toBe(2);
  });

  it('passes an event type it does not know through, and run skips it', async () => {
    const { sandbox } = await ctx.sandbox();
    const noisy: Program = async (c) => {
      c.command?.emit('progress', { percent: 40 });
      c.command?.events.push({ id: 99, event: 'odd', data: 'not json' });
      c.stdout('done\n');
      return 0;
    };
    ctx.fake.programs.set('noisy', noisy);
    const events = (await collect(sandbox.commands.stream('noisy'))) as unknown as { type: string; id: string; raw: unknown }[];
    expect(events.map((e) => e.type)).toEqual(['started', 'progress', 'odd', 'stdout', 'exit']);
    expect(events[1]).toEqual({ type: 'progress', id: '2', raw: { percent: 40 } });
    expect(events[2]).toEqual({ type: 'odd', id: '99', raw: 'not json' });
    expect((await sandbox.commands.run('noisy')).stdout).toBe('done\n');
  });

  it('leaves the command running when the caller stops reading', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    for await (const event of sandbox.commands.stream('sleep infinity')) {
      expect(event.type).toBe('started');
      break;
    }
    const command = [...fakeSandbox.commands.values()][0];
    expect(command?.exited).toBe(false);
    await eventually(() => command?.listeners.size === 0); // the connection closed
  });

  it('raises an error event, whose code decides, and does not reattach', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('fails', lines(['a\n']));
    ctx.fake.commandFaults.set('fails', [{ kind: 'error', afterEvents: 2, code: 'backend_error', message: 'The backend failed.' }]);
    const seen: CommandEvent[] = [];
    const error = await failure(
      (async () => {
        for await (const event of sandbox.commands.stream('fails')) seen.push(event);
      })(),
    );
    expect(error).toBeInstanceOf(KelnApiError);
    expect(error).toMatchObject({ status: undefined, code: 'backend_error', type: 'api_error', message: 'The backend failed.' });
    expect((error as KelnApiError).body).toBe(errorBody(502, 'backend_error', 'The backend failed.'));
    expect(seen.map((e) => e.type)).toEqual(['started', 'stdout']);
    expect(ctx.fake.requestsTo('GET', /\/events$/)).toHaveLength(0);
  });

  it('raises an event it knows whose data it cannot read', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('garbled', async (c) => {
      c.command?.events.push({ id: 2, event: 'exit', data: 'null' });
      return 0;
    });
    const error = await failure(collect(sandbox.commands.stream('garbled')));
    expect(error).toBeInstanceOf(KelnApiError);
    expect(error).toMatchObject({ body: 'null' });
  });

  it('names the command an error event ended, so the caller can reach it again', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('fails', async (c) => await c.killed.then(() => 0));
    ctx.fake.commandFaults.set('fails', [{ kind: 'error', afterEvents: 1, code: 'backend_error' }]);
    const error = (await failure(sandbox.commands.run('fails'))) as KelnApiError;
    const commandId = [...fakeSandbox.commands.keys()][0];
    expect(error).toBeInstanceOf(KelnApiError);
    expect(error.code).toBe('backend_error');
    expect(error.commandId).toBe(commandId);
    expect((await sandbox.commands.get(error.commandId!)).state).toBe('running');
  });

  it('names no command when the API never named one', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('POST', /\/commands$/, 400, errorBody(400, 'invalid_parameter', 'No such directory.', 'cwd'));
    const error = (await failure(sandbox.commands.run('pwd', { cwd: '/none' }))) as KelnApiError;
    expect(error).toMatchObject({ status: 400, code: 'invalid_parameter' });
    expect(error.commandId).toBeUndefined();
  });
});

describe('reattach', () => {
  it('reattaches with Last-Event-ID after a dropped stream, and loses or repeats nothing', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('count', lines(['1\n', '2\n', '3\n', '4\n']));
    ctx.fake.commandFaults.set('count', [
      { kind: 'drop', afterEvents: 3 }, // started, 1, 2
      { kind: 'drop', afterEvents: 1 }, // 3
    ]);
    const events = await collect(sandbox.commands.stream('count'));
    expect(events.map((e) => e.id)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(outputOf(events)).toBe('1\n2\n3\n4\n');
    expect(ctx.fake.requestsTo('GET', /\/events$/).map((r) => r.headers['last-event-id'])).toEqual(['3', '4']);
    expect(ctx.fake.requestsTo('POST', /\/commands$/)).toHaveLength(1);
  });

  it('loses or repeats nothing when the close comes with the events, which Node 24 then discards', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('count', lines(['1\n', '2\n', '3\n', '4\n']));
    ctx.fake.commandFaults.set('count', [{ kind: 'drop-with-data', afterEvents: 3 }]);
    const events = await collect(sandbox.commands.stream('count'));
    expect(events.map((e) => e.id)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(outputOf(events)).toBe('1\n2\n3\n4\n');
    expect(ctx.fake.requestsTo('POST', /\/commands$/)).toHaveLength(1);
  });

  it('run sees the same: nothing lost, nothing repeated', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('count', lines(['1\n', '2\n'], ['e\n'], 5));
    ctx.fake.commandFaults.set('count', [{ kind: 'drop', afterEvents: 2 }]);
    expect(await sandbox.commands.run('count')).toMatchObject({ exitCode: 5, stdout: '1\n2\n', stderr: 'e\n' });
  });

  it('gets an event the drop cut in half again, once', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('cut', lines(['1\n', '2\n', '3\n']));
    ctx.fake.commandFaults.set('cut', [{ kind: 'cut', afterEvents: 2 }]);
    const events = await collect(sandbox.commands.stream('cut'));
    expect(outputOf(events)).toBe('1\n2\n3\n');
    expect(ctx.fake.requestsTo('GET', /\/events$/).map((r) => r.headers['last-event-id'])).toEqual(['2']);
  });

  it('uses the Keln-Command-Id header for a stream lost before started', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('quick', lines(['ok\n']));
    ctx.fake.commandFaults.set('quick', [{ kind: 'drop', afterEvents: 0 }]);
    const result = await sandbox.commands.run('quick');
    expect(result.stdout).toBe('ok\n');
    const commandId = [...fakeSandbox.commands.keys()][0];
    expect(result.id).toBe(commandId);
    const attach = ctx.fake.requestsTo('GET', /\/events$/);
    expect(attach).toHaveLength(1);
    expect(attach[0]!.path).toContain(commandId);
    expect(attach[0]!.headers['last-event-id']).toBeUndefined();
    expect(ctx.fake.requestsTo('POST', /\/commands$/)).toHaveLength(1);
  });

  it('takes the command’s id from started when the header is missing', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.sendCommandIdHeader = false;
    ctx.fake.programs.set('count', lines(['1\n', '2\n']));
    ctx.fake.commandFaults.set('count', [{ kind: 'drop', afterEvents: 2 }]);
    const events = await collect(sandbox.commands.stream('count'));
    expect(events.map((e) => e.id)).toEqual(['1', '2', '3', '4']);
    expect(ctx.fake.requestsTo('POST', /\/commands$/)).toHaveLength(1);
    const attach = ctx.fake.requestsTo('GET', /\/events$/);
    expect(attach.map((r) => r.headers['last-event-id'])).toEqual(['2']);
    expect(attach[0]!.path).toContain([...fakeSandbox.commands.keys()][0]);
  });

  it('sends the same key again when a stream was lost with no name at all, and the command runs once', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    let runs = 0;
    ctx.fake.programs.set('once', async (c) => {
      runs += 1;
      c.stdout('ok\n');
      return 0;
    });
    ctx.fake.sendCommandIdHeader = false;
    ctx.fake.commandFaults.set('once', [{ kind: 'drop', afterEvents: 0 }]);
    expect((await sandbox.commands.run('once')).stdout).toBe('ok\n');
    expect(runs).toBe(1);
    const posts = ctx.fake.requestsTo('POST', /\/commands$/);
    expect(posts).toHaveLength(2);
    expect(posts[0]!.headers['idempotency-key']).toBe(posts[1]!.headers['idempotency-key']);
    expect([...fakeSandbox.commands.values()][0]?.replays).toBe(1);
  });

  it('reattaches a stream that goes quiet past the idle timeout', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('quiet', lines(['1\n', '2\n']));
    ctx.fake.commandFaults.set('quiet', [{ kind: 'stall', afterEvents: 2 }]);
    const again = await ctx.keln({ streamIdleTimeoutMs: 50 }).sandboxes.get(sandbox.id);
    expect((await again.commands.run('quiet')).stdout).toBe('1\n2\n');
    expect(ctx.fake.requestsTo('GET', /\/events$/).map((r) => r.headers['last-event-id'])).toEqual(['2']);
  });

  it('waits on a silent stream as long as it likes with the idle timeout off', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.commandFaults.set('slow', [{ kind: 'stall', afterEvents: 1 }]);
    ctx.fake.programs.set('slow', lines(['never read\n']));
    const again = await ctx.keln({ streamIdleTimeoutMs: 0 }).sandboxes.get(sandbox.id);
    const controller = new AbortController();
    const running = again.commands.run('slow', { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ctx.fake.requestsTo('GET', /\/events$/)).toHaveLength(0);
    controller.abort();
    await failure(running);
  });

  it('gives up after maxReattachAttempts in a row that delivered nothing', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('dead', lines(['1\n']));
    ctx.fake.commandFaults.set('dead', Array.from({ length: 10 }, () => ({ kind: 'drop', afterEvents: 0 }) as const));
    const again = await ctx.keln({ maxReattachAttempts: 2 }).sandboxes.get(sandbox.id);
    const error = await failure(again.commands.run('dead'));
    expect(error).toBeInstanceOf(KelnConnectionError);
    expect((error as Error).message).toMatch(/cmd_[a-z0-9]{20}/);
    expect((error as KelnConnectionError).commandId).toMatch(/^cmd_[a-z0-9]{20}$/);
    expect(ctx.fake.requestsTo('GET', /\/events$/)).toHaveLength(2);
  });

  it('does not reattach at all with maxReattachAttempts 0', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('dead', lines(['1\n']));
    ctx.fake.commandFaults.set('dead', [{ kind: 'drop', afterEvents: 0 }]);
    const again = await ctx.keln({ maxReattachAttempts: 0 }).sandboxes.get(sandbox.id);
    expect(await failure(again.commands.run('dead'))).toBeInstanceOf(KelnConnectionError);
    expect(ctx.fake.requestsTo('GET', /\/events$/)).toHaveLength(0);
  });

  it('counts only drops in a row: a stream that delivers resets the count', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('flaky', lines(['1\n', '2\n', '3\n', '4\n', '5\n', '6\n']));
    ctx.fake.commandFaults.set('flaky', Array.from({ length: 6 }, () => ({ kind: 'drop', afterEvents: 1 }) as const));
    const again = await ctx.keln({ maxReattachAttempts: 1 }).sandboxes.get(sandbox.id);
    expect((await again.commands.run('flaky')).stdout).toBe('1\n2\n3\n4\n5\n6\n');
  });

  it('lets a long silent command survive any number of drops: a ping is a live stream', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('silent', lines(['end\n']));
    ctx.fake.commandFaults.set('silent', Array.from({ length: 5 }, () => ({ kind: 'ping-drop', afterEvents: 0 }) as const));
    const again = await ctx.keln({ maxReattachAttempts: 1 }).sandboxes.get(sandbox.id);
    expect((await again.commands.run('silent')).stdout).toBe('end\n');
    expect(ctx.fake.requestsTo('GET', /\/events$/)).toHaveLength(5);
  });

  it('retries a reattach the API refuses for now, then keeps reading', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('count', lines(['1\n', '2\n']));
    ctx.fake.commandFaults.set('count', [{ kind: 'drop', afterEvents: 2 }]);
    ctx.fake.inject('GET', /\/events$/, 503, errorBody(503, 'temporarily_unavailable', 'Again.'), 2);
    expect((await sandbox.commands.run('count')).stdout).toBe('1\n2\n');
    expect(ctx.fake.requestsTo('GET', /\/events$/)).toHaveLength(3);
  });

  it('raises the API’s refusal of a reattach at once: a paused sandbox', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('count', lines(['1\n']));
    ctx.fake.commandFaults.set('count', [{ kind: 'drop', afterEvents: 2 }]);
    ctx.fake.inject('GET', /\/events$/, 409, errorBody(409, 'sandbox_paused', 'The sandbox is paused.'));
    const error = await failure(sandbox.commands.run('count'));
    expect(error).toMatchObject({ status: 409, code: 'sandbox_paused' });
    expect((error as KelnApiError).commandId).toMatch(/^cmd_[a-z0-9]{20}$/);
  });

  it('reattaches an events() stream too', async () => {
    const { sandbox } = await ctx.sandbox();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.fake.programs.set('later', async (c) => {
      await gate;
      c.stdout('1\n');
      c.stdout('2\n');
      return 0;
    });
    const command = await sandbox.commands.start('later');
    const fakeCommand = ctx.fake.only().commands.get(command.id);
    fakeCommand?.faults.push({ kind: 'drop', afterEvents: 2 });
    release();
    const events = await collect(command.events());
    expect(outputOf(events)).toBe('1\n2\n');
    expect(ctx.fake.requestsTo('GET', /\/events$/).map((r) => r.headers['last-event-id'])).toEqual([undefined, '2']);
  });
});

describe('a background command', () => {
  it('start returns the command at once, with the API’s fields', async () => {
    const { sandbox } = await ctx.sandbox();
    const command = await sandbox.commands.start('sleep infinity', { timeoutS: 60 });
    expect(command).toBeInstanceOf(Command);
    expect(command).toMatchObject({
      object: 'command',
      sandboxId: sandbox.id,
      state: 'running',
      argv: ['bash', '-lc', 'sleep infinity'],
      exitCode: null,
      exitSignal: null,
      oomKilled: false,
      stdin: false,
      endedAt: null,
    });
    expect(command.id).toMatch(/^cmd_/);
    expect(command.startedAt).toBeTypeOf('number');
    expect(command.raw.sandbox_id).toBe(sandbox.id);
    expect(ctx.fake.commandBodies()).toEqual([{ command: 'sleep infinity', timeout_s: 60, background: true }]);
    await command.kill();
  });

  it('wait returns the whole output and the exit', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('job', lines(['a\n'], ['b\n'], 4));
    const command = await sandbox.commands.start('job');
    const out: string[] = [];
    expect(await command.wait({ onStdout: (t) => out.push(t) })).toEqual({
      id: command.id,
      exitCode: 4,
      stdout: 'a\n',
      stderr: 'b\n',
      exitSignal: null,
      oomKilled: false,
    });
    expect(out).toEqual(['a\n']);
    expect(await command.wait()).toMatchObject({ stdout: 'a\n' }); // an exited command replays
  });

  it('events takes up after lastEventId', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.programs.set('job', lines(['a\n', 'b\n']));
    const command = await sandbox.commands.start('job');
    await command.wait();
    const all = await collect(command.events());
    expect(all.map((e) => e.type)).toEqual(['started', 'stdout', 'stdout', 'exit']);
    const rest = await collect(command.events({ lastEventId: '2' }));
    expect(outputOf(rest)).toBe('b\n');
    expect(ctx.fake.requestsTo('GET', /\/events$/).at(-1)?.headers['last-event-id']).toBe('2');
  });

  it('write and closeStdin feed its stdin', async () => {
    const { sandbox } = await ctx.sandbox();
    const command = await sandbox.commands.start('cat', { stdin: true });
    expect(command.stdin).toBe(true);
    await command.write('abc\n');
    await command.write(new Uint8Array([0x64, 0x65, 0x66]));
    await command.closeStdin();
    expect((await command.wait()).stdout).toBe('abc\ndef');
    const posts = ctx.fake.requestsTo('POST', /\/stdin$/);
    expect(posts[0]?.headers['content-type']).toBe('application/octet-stream');
    expect(posts[1]?.body).toEqual(Buffer.from('def'));
    await command.closeStdin().catch(() => undefined);
  });

  it('write raises stdin_not_open without stdin: true', async () => {
    const { sandbox } = await ctx.sandbox();
    const command = await sandbox.commands.start('sleep infinity');
    expect(await failure(command.write('x'))).toMatchObject({ status: 409, code: 'stdin_not_open' });
    await command.kill();
  });

  it('kill ends it, and killing it again changes nothing', async () => {
    const { sandbox } = await ctx.sandbox();
    const command = await sandbox.commands.start('sleep infinity');
    expect(await command.kill()).toBe(command);
    expect(await command.wait()).toMatchObject({ exitSignal: 9, exitCode: null });
    await command.refresh();
    expect(command).toMatchObject({ state: 'exited', exitSignal: 9, exitCode: null });
    expect(command.endedAt).toBeTypeOf('number');
    await command.kill();
    expect(command.state).toBe('exited');
  });

  it('signal sends a name or a number', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    const command = await sandbox.commands.start('sleep infinity');
    await command.signal('SIGTERM');
    expect(await command.wait()).toMatchObject({ exitSignal: 15 });
    const second = await sandbox.commands.start('sleep infinity');
    expect(await second.signal(2)).toBe(second);
    expect(fakeSandbox.commands.get(second.id)?.signals).toEqual([2]);
    expect(JSON.parse(ctx.fake.requestsTo('POST', /\/signal$/)[1]!.body.toString())).toEqual({ signal: 2 });
    expect(await failure(second.signal('NOPE'))).toMatchObject({ status: 400, param: 'signal' });
  });

  it('refresh updates it in place, and a new field or state is reachable', async () => {
    const { sandbox } = await ctx.sandbox();
    const command = await sandbox.commands.start('sleep infinity');
    const path = new RegExp(`/commands/${command.id}$`);
    ctx.fake.inject('GET', path, 200, JSON.stringify({ ...command.raw, state: 'frozen', region: 'us' }));
    expect(await command.refresh()).toBe(command);
    expect(command.state).toBe('frozen');
    expect(command.raw.region).toBe('us');
    await command.kill();
  });

  it('commands.get finds it, and commands.list lists them, newest first', async () => {
    const { sandbox } = await ctx.sandbox();
    const first = await sandbox.commands.start('echo a');
    const second = await sandbox.commands.start('echo b');
    expect((await sandbox.commands.get(first.id)).id).toBe(first.id);
    const listed = await sandbox.commands.list();
    expect(listed.map((c) => c.id)).toEqual([second.id, first.id]);
    expect(listed[0]).toBeInstanceOf(Command);
    expect(await failure(sandbox.commands.get('cmd_nope'))).toMatchObject({ status: 404, code: 'command_not_found' });
  });
});
