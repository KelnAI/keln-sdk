import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Keln, type Command, type Sandbox, type SandboxImage, type Terminal } from '../src/index.js';
import { waitScale } from '../src/util.js';
import { errorBody, FAKE_KEY } from './fake-keln.js';
import { collect, eventually, failure, useFake, within } from './helpers.js';

const ctx = useFake();

class Stop extends Error {}

type Subjects = { keln: Keln; sandbox: Sandbox; command: Command; terminal: Terminal; image: SandboxImage };
type Call = (subjects: Subjects, signal: AbortSignal) => PromiseLike<unknown>;

/** Every call of the SDK that goes over HTTP, each with the caller's signal. */
const CALLS: [string, Call][] = [
  ['sandboxes.get', ({ keln, sandbox }, signal) => keln.sandboxes.get(sandbox.id, { signal })],
  ['sandboxes.list', ({ keln }, signal) => collect(keln.sandboxes.list({ signal }))],
  ['templates.list', ({ keln }, signal) => keln.templates.list({ signal })],
  ['sandbox.refresh', ({ sandbox }, signal) => sandbox.refresh({ signal })],
  ['sandbox.update', ({ sandbox }, signal) => sandbox.update({ ports: [], signal })],
  ['sandbox.setTimeout', ({ sandbox }, signal) => sandbox.setTimeout(60, { signal })],
  ['sandbox.pause', ({ sandbox }, signal) => sandbox.pause({ signal })],
  ['sandbox.resume', ({ sandbox }, signal) => sandbox.resume({ signal })],
  ['sandbox.delete', ({ sandbox }, signal) => sandbox.delete({ signal })],
  ['commands.run', ({ sandbox }, signal) => sandbox.commands.run('echo a', { signal })],
  ['commands.stream', ({ sandbox }, signal) => collect(sandbox.commands.stream('echo a', { signal }))],
  ['commands.start', ({ sandbox }, signal) => sandbox.commands.start('echo a', { signal })],
  ['commands.get', ({ sandbox, command }, signal) => sandbox.commands.get(command.id, { signal })],
  ['commands.list', ({ sandbox }, signal) => sandbox.commands.list({ signal })],
  ['command.wait', ({ command }, signal) => command.wait({ signal })],
  ['command.events', ({ command }, signal) => collect(command.events({ signal }))],
  ['command.refresh', ({ command }, signal) => command.refresh({ signal })],
  ['command.kill', ({ command }, signal) => command.kill({ signal })],
  ['command.signal', ({ command }, signal) => command.signal(15, { signal })],
  ['command.write', ({ command }, signal) => command.write('x', { signal })],
  ['command.closeStdin', ({ command }, signal) => command.closeStdin({ signal })],
  ['files.read', ({ sandbox }, signal) => sandbox.files.read('/tmp/a', { signal })],
  ['files.readText', ({ sandbox }, signal) => sandbox.files.readText('/tmp/a', { signal })],
  ['files.stream', ({ sandbox }, signal) => collect(sandbox.files.stream('/tmp/a', { signal }))],
  ['files.write', ({ sandbox }, signal) => sandbox.files.write('/tmp/a', 'x', { signal })],
  ['files.list', ({ sandbox }, signal) => sandbox.files.list('/tmp', { signal })],
  ['files.stat', ({ sandbox }, signal) => sandbox.files.stat('/tmp/a', { signal })],
  ['files.delete', ({ sandbox }, signal) => sandbox.files.delete('/tmp/a', { signal })],
  ['files.mkdir', ({ sandbox }, signal) => sandbox.files.mkdir('/tmp/d', { signal })],
  ['files.move', ({ sandbox }, signal) => sandbox.files.move('/tmp/a', '/tmp/b', { signal })],
  ['terminals.create', ({ sandbox }, signal) => sandbox.terminals.create({ signal })],
  ['terminals.list', ({ sandbox }, signal) => sandbox.terminals.list({ signal })],
  ['terminals.get', ({ sandbox, terminal }, signal) => sandbox.terminals.get(terminal.id, { signal })],
  ['terminal.refresh', ({ terminal }, signal) => terminal.refresh({ signal })],
  ['terminal.resize', ({ terminal }, signal) => terminal.resize(90, 30, { signal })],
  ['terminal.kill', ({ terminal }, signal) => terminal.kill({ signal })],
  ['sandboxImages.get', ({ keln, image }, signal) => keln.sandboxImages.get(image.id, { signal })],
  ['sandboxImages.list', ({ keln }, signal) => collect(keln.sandboxImages.list({ signal }))],
  ['sandboxImages.delete', ({ keln, image }, signal) => keln.sandboxImages.delete(image.id, { signal })],
  ['image.refresh', ({ image }, signal) => image.refresh({ signal })],
  ['image.wait', ({ image }, signal) => image.wait({ signal })],
  ['image.delete', ({ image }, signal) => image.delete({ signal })],
];

/** A client whose `fetch` hangs until the request's own signal aborts, once `hang.on` is set. */
async function subjects(hang: { on: boolean }): Promise<Subjects> {
  const keln = ctx.keln({
    fetch: (input, init) => {
      if (!hang.on) return fetch(input, init);
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal ?? undefined;
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    },
  });
  const sandbox = await keln.sandboxes.create();
  const command = await sandbox.commands.start('sleep infinity', { stdin: true });
  const terminal = await sandbox.terminals.create();
  ctx.fake.nextImage = { polls: 1_000_000 }; // `creating` for good, so `image.wait()` has something to wait for
  const image = await keln.sandboxImages.create(sandbox.id, { wait: false });
  return { keln, sandbox, command, terminal, image };
}

describe('every call takes an AbortSignal', () => {
  it.each(CALLS)('%s stops for one already aborted, with its reason, and sends nothing', async (_name, call) => {
    const reason = new Stop('stop');
    const all = await subjects({ on: false });
    ctx.fake.requests.length = 0;
    expect(await failure(within(1000, call(all, AbortSignal.abort(reason))))).toBe(reason);
    expect(ctx.fake.requests).toHaveLength(0);
  });

  it.each(CALLS)('%s stops as soon as it aborts, mid-call', async (_name, call) => {
    const hang = { on: false };
    const all = await subjects(hang);
    hang.on = true;
    const controller = new AbortController();
    const reason = new Stop('stop');
    const pending = call(all, controller.signal);
    setTimeout(() => controller.abort(reason), 5);
    expect(await failure(within(1000, pending))).toBe(reason);
  });

  it('sandboxes.create stops for one already aborted, and starts nothing', async () => {
    const reason = new Stop('stop');
    expect(await failure(ctx.keln().sandboxes.create({ signal: AbortSignal.abort(reason) }))).toBe(reason);
    expect(ctx.fake.requests).toHaveLength(0);
  });

  it('sandboxImages.create and sandbox.snapshot stop for one already aborted, and save nothing', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.requests.length = 0;
    const reason = new Stop('stop');
    expect(await failure(ctx.keln().sandboxImages.create(sandbox.id, { signal: AbortSignal.abort(reason) }))).toBe(reason);
    expect(await failure(sandbox.snapshot({ signal: AbortSignal.abort(reason) }))).toBe(reason);
    expect(ctx.fake.requests).toHaveLength(0);
  });

  it('terminal.attach stops for one already aborted', async () => {
    const reason = new Stop('stop');
    const all = await subjects({ on: false });
    expect(await failure(all.terminal.attach({ signal: AbortSignal.abort(reason) }))).toBe(reason);
    expect(ctx.fake.requestsTo('WS', /\/ws$/)).toHaveLength(0);
  });
});

describe('an abort while something waits', () => {
  /** A server that accepts connections and never answers. */
  async function silentServer(): Promise<{ url: string; server: Server }> {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
  }

  it('a real fetch to a server that never answers', async () => {
    const { url, server } = await silentServer();
    try {
      const controller = new AbortController();
      const keln = new Keln({ apiKey: FAKE_KEY, baseUrl: url });
      const pending = keln.templates.list({ signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      expect((await failure(within(1000, pending))) as Error).toMatchObject({ name: 'AbortError' });
    } finally {
      server.close();
    }
  });

  it('an upgrade that never answers', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create();
    const { url, server } = await silentServer();
    try {
      const keln = new Keln({ apiKey: FAKE_KEY, baseUrl: url, fetch: async () => new Response(JSON.stringify(terminal.raw)) });
      const elsewhere = await (await keln.sandboxes.get(sandbox.id)).terminals.get(terminal.id);
      const controller = new AbortController();
      const reason = new Stop('stop');
      const pending = elsewhere.attach({ signal: controller.signal });
      setTimeout(() => controller.abort(reason), 20);
      expect(await failure(within(1000, pending))).toBe(reason);
    } finally {
      server.close();
    }
  });

  it('a retry’s wait', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.requests.length = 0;
    ctx.fake.inject('GET', /sbx_/, 503, errorBody(503, 'capacity_unavailable', 'Full.'), 5, { 'retry-after': '1000' });
    const controller = new AbortController();
    const pending = sandbox.refresh({ signal: controller.signal });
    await eventually(() => ctx.fake.requests.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 30)); // the answer is back, and the retry waits
    controller.abort();
    expect((await failure(within(1000, pending))) as Error).toMatchObject({ name: 'AbortError' });
  });

  it('a create that has not answered: it stops at once, and what it started is stopped', async () => {
    const controller = new AbortController();
    const reason = new Stop('stop');
    const keln = ctx.keln({
      fetch: async (input, init) => {
        if (init?.method === 'POST') await new Promise((resolve) => setTimeout(resolve, 100));
        return await fetch(input, init);
      },
    });
    const pending = keln.sandboxes.create({ signal: controller.signal });
    setTimeout(() => controller.abort(reason), 5);
    expect(await failure(within(50, pending))).toBe(reason);
    await eventually(() => ctx.fake.sandboxes.size === 1 && ctx.fake.only().state === 'stopped');
  });

  it('a create waiting for a slow start: it stops at once, and the sandbox is stopped', async () => {
    ctx.fake.nextCreate = { state: 'starting', polls: 100_000 };
    const controller = new AbortController();
    const reason = new Stop('stop');
    const pending = ctx.keln().sandboxes.create({ signal: controller.signal });
    await eventually(() => ctx.fake.requestsTo('GET', /sbx_/).length >= 2);
    controller.abort(reason);
    expect(await failure(within(1000, pending))).toBe(reason);
    await eventually(() => ctx.fake.only().state === 'stopped');
  });

  it('a create waiting for a slow start: the stop does not hold the abort back', async () => {
    ctx.fake.nextCreate = { state: 'starting', polls: 100_000 };
    const keln = ctx.keln({
      fetch: async (input, init) => {
        if (init?.method === 'DELETE') await new Promise((resolve) => setTimeout(resolve, 300));
        return await fetch(input, init);
      },
    });
    const controller = new AbortController();
    const reason = new Stop('stop');
    const pending = keln.sandboxes.create({ signal: controller.signal });
    await eventually(() => ctx.fake.requestsTo('GET', /sbx_/).length >= 2);
    controller.abort(reason);
    expect(await failure(within(150, pending))).toBe(reason);
    await eventually(() => ctx.fake.only().state === 'stopped');
  });

  it('a snapshot that has not answered: it stops at once, and what it saved is deleted', async () => {
    const { sandbox } = await ctx.sandbox();
    const controller = new AbortController();
    const reason = new Stop('stop');
    const keln = ctx.keln({
      fetch: async (input, init) => {
        if (init?.method === 'POST') await new Promise((resolve) => setTimeout(resolve, 100));
        return await fetch(input, init);
      },
    });
    const pending = keln.sandboxImages.create(sandbox.id, { signal: controller.signal });
    setTimeout(() => controller.abort(reason), 5);
    expect(await failure(within(50, pending))).toBe(reason);
    await eventually(() => ctx.fake.requestsTo('DELETE', /^\/v1\/images\/img_/).length === 1);
    expect(ctx.fake.requestsTo('POST', /\/snapshot$/)).toHaveLength(1);
    expect(ctx.fake.images.size).toBe(0);
  });

  it('a snapshot waiting for the save: it stops at once, and the image is deleted', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 100_000 };
    const controller = new AbortController();
    const reason = new Stop('stop');
    const pending = sandbox.snapshot({ signal: controller.signal });
    await eventually(() => ctx.fake.requestsTo('GET', /^\/v1\/images\/img_/).length >= 2);
    controller.abort(reason);
    expect(await failure(within(1000, pending))).toBe(reason);
    await eventually(() => ctx.fake.images.size === 0);
  });

  it('an image wait: it stops at once, and the image is left alone', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 100_000 };
    const image = await sandbox.snapshot({ wait: false });
    const controller = new AbortController();
    const pending = image.wait({ signal: controller.signal });
    await eventually(() => ctx.fake.requestsTo('GET', /^\/v1\/images\/img_/).length >= 2);
    controller.abort();
    await failure(within(1000, pending));
    expect(ctx.fake.onlyImage().state).toBe('creating');
    expect(ctx.fake.requestsTo('DELETE', /^\/v1\/images\//)).toHaveLength(0);
  });

  it('a resume waiting for a slow start: it stops at once, and the sandbox is left alone', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    await sandbox.pause();
    ctx.fake.nextResume = { state: 'starting', polls: 100_000 };
    const controller = new AbortController();
    const pending = sandbox.resume({ signal: controller.signal });
    await eventually(() => ctx.fake.requestsTo('GET', /sbx_/).length >= 3);
    controller.abort();
    await failure(within(1000, pending));
    expect(fakeSandbox.state).toBe('starting');
    expect(ctx.fake.requestsTo('DELETE', /sbx_/)).toHaveLength(0);
  });

  it('a running command: it stops the waiting, and the command runs on', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    const controller = new AbortController();
    const reason = new Stop('stop');
    const pending = sandbox.commands.run('sleep infinity', { signal: controller.signal });
    await eventually(() => fakeSandbox.commands.size === 1);
    controller.abort(reason);
    expect(await failure(within(1000, pending))).toBe(reason);
    expect([...fakeSandbox.commands.values()][0]?.exited).toBe(false);
  });

  it('a stream with no reattach left: the reason, not a connection error', async () => {
    const { sandbox } = await ctx.sandbox();
    const again = await ctx.keln({ maxReattachAttempts: 0 }).sandboxes.get(sandbox.id);
    const controller = new AbortController();
    const reason = new Stop('stop');
    const reading = (async () => {
      for await (const event of again.commands.stream('sleep infinity', { signal: controller.signal })) {
        expect(event.type).toBe('started');
        controller.abort(reason);
      }
    })();
    expect(await failure(within(1000, reading))).toBe(reason);
  });

  it('a reattach’s wait', async () => {
    const { sandbox } = await ctx.sandbox();
    waitScale.factor = 1; // the first wait is 500 ms
    ctx.fake.commandFaults.set('sleep infinity', [{ kind: 'drop', afterEvents: 1 }]);
    const controller = new AbortController();
    const reason = new Stop('stop');
    const seen: string[] = [];
    const reading = (async () => {
      for await (const event of sandbox.commands.stream('sleep infinity', { signal: controller.signal })) seen.push(event.type);
    })();
    await eventually(() => seen.length === 1);
    setTimeout(() => controller.abort(reason), 50);
    expect(await failure(within(250, reading))).toBe(reason);
    expect(seen).toEqual(['started']);
    expect(ctx.fake.requestsTo('GET', /\/events$/)).toHaveLength(0);
  });

  it('a file stream that has begun', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    fakeSandbox.files.set('/tmp/big', new Uint8Array(1024));
    ctx.fake.hangFileBodies = true;
    const controller = new AbortController();
    const reason = new Stop('stop');
    const reading = (async () => {
      for await (const chunk of sandbox.files.stream('/tmp/big', { signal: controller.signal })) {
        expect(chunk.length).toBeGreaterThan(0);
        controller.abort(reason);
      }
    })();
    expect(await failure(within(1000, reading))).toBe(reason);
  });

  it('a terminal socket: aborting ends the iteration with the reason, at once', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.programs.set('forever', async (c) => {
      c.stdout('one\n');
      c.stdout('two\n');
      await c.killed;
      return 0;
    });
    const controller = new AbortController();
    const reason = new Stop('stop');
    const terminal = await sandbox.terminals.create({ command: 'forever' });
    const socket = await terminal.attach({ signal: controller.signal });
    const seen: Uint8Array[] = [];
    const reading = (async () => {
      for await (const chunk of socket) {
        seen.push(chunk);
        await new Promise((resolve) => setTimeout(resolve, 30)); // the second chunk is queued by now
        controller.abort(reason);
      }
    })();
    expect(await failure(within(1000, reading))).toBe(reason);
    expect(seen).toHaveLength(1);
    expect(fakeSandbox.terminals.get(terminal.id)?.exited).toBe(false);
  });
});
