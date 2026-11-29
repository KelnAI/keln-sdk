import { describe, expect, it } from 'vitest';
import { KelnApiError, KelnConnectionError } from '../src/index.js';
import { errorBody } from './fake-keln.js';
import { collect, failure, useFake, within } from './helpers.js';

const ctx = useFake();

const SANDBOX = /^\/v1\/sandboxes\/sbx_[a-z0-9]{20}$/;
const CREATE = /^\/v1\/sandboxes$/;

/** A `fetch` that fails `times` times before it reaches the API, the way `fetch` reports it. */
function failingFetch(times: number): typeof fetch {
  let left = times;
  return async (input, init) => {
    if (left-- > 0) throw new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
    return await fetch(input, init);
  };
}

describe('retries', () => {
  it.each([
    [429, 'rate_limited'],
    [502, 'backend_error'],
    [503, 'temporarily_unavailable'],
  ])('tries a read again after a %i', async (status, code) => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('GET', SANDBOX, status, errorBody(status, code, 'Again.'), 2);
    await sandbox.refresh();
    expect(ctx.fake.requestsTo('GET', SANDBOX)).toHaveLength(4); // the first get, two refused, the one answered
  });

  it('tries a read again after a transport failure', async () => {
    const { sandbox } = await ctx.sandbox();
    const keln = ctx.keln({ fetch: failingFetch(2) });
    expect((await keln.sandboxes.get(sandbox.id)).id).toBe(sandbox.id);
  });

  it('tries a read again when the answer breaks halfway', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    fakeSandbox.files.set('/tmp/a', new Uint8Array([1, 2, 3]));
    let broken = 0;
    const keln = ctx.keln({
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (!String(input).includes('/files') || broken > 0) return response;
        broken += 1;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new TypeError('terminated'));
          },
        });
        return new Response(body, { status: 200 });
      },
    });
    const again = await keln.sandboxes.get(sandbox.id);
    expect(await again.files.read('/tmp/a')).toEqual(new Uint8Array([1, 2, 3]));
    expect(broken).toBe(1);
  });

  it('tries a delete again', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('DELETE', SANDBOX, 503, errorBody(503, 'temporarily_unavailable', 'Again.'));
    expect((await sandbox.delete()).state).toBe('stopped');
    expect(ctx.fake.requestsTo('DELETE', SANDBOX)).toHaveLength(2);
  });

  it('tries a POST with an Idempotency-Key again, with the same key', async () => {
    ctx.fake.inject('POST', CREATE, 502, errorBody(502, 'backend_error', 'Again.'));
    ctx.fake.inject('POST', CREATE, 429, errorBody(429, 'rate_limited', 'Again.'));
    await ctx.keln().sandboxes.create();
    const creates = ctx.fake.requestsTo('POST', CREATE);
    expect(creates).toHaveLength(3);
    expect(new Set(creates.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(ctx.fake.sandboxes.size).toBe(1);
  });

  it('waits as long as Retry-After says, even past the longest backoff', async () => {
    ctx.fake.inject('POST', CREATE, 503, errorBody(503, 'capacity_unavailable', 'Full.'), 1, { 'retry-after': '30' });
    await ctx.keln().sandboxes.create();
    const [first, second] = ctx.fake.requestsTo('POST', CREATE);
    // The tests scale waits by 0.01: 30 s is 300 ms here, and the longest backoff, 5 s, is 50 ms.
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(280);
  });

  it('backs off without Retry-After, longer each time', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('GET', SANDBOX, 503, errorBody(503, 'temporarily_unavailable', 'Again.'), 3);
    await sandbox.refresh();
    const [, a, b, c, d] = ctx.fake.requestsTo('GET', SANDBOX).map((r) => r.at);
    // 5, 10, 20 ms at the tests' scale. Timers may run late, never early; `Date.now()` rounds.
    expect(b! - a!).toBeGreaterThanOrEqual(4);
    expect(c! - b!).toBeGreaterThanOrEqual(9);
    expect(d! - c!).toBeGreaterThanOrEqual(19);
  });

  it('gives up after maxRetries, with the last error', async () => {
    const { sandbox } = await ctx.sandbox();
    const keln = ctx.keln({ maxRetries: 2 });
    const again = await keln.sandboxes.get(sandbox.id);
    ctx.fake.requests.length = 0;
    ctx.fake.inject('GET', SANDBOX, 503, errorBody(503, 'temporarily_unavailable', 'Still down.'), 10);
    expect(await failure(again.refresh())).toMatchObject({ status: 503, message: 'Still down.' });
    expect(ctx.fake.requests).toHaveLength(3);
  });

  it('does not retry at all with maxRetries 0', async () => {
    const { sandbox } = await ctx.sandbox();
    const again = await ctx.keln({ maxRetries: 0 }).sandboxes.get(sandbox.id);
    ctx.fake.requests.length = 0;
    ctx.fake.inject('GET', SANDBOX, 503, errorBody(503, 'temporarily_unavailable', 'Down.'));
    await failure(again.refresh());
    expect(ctx.fake.requests).toHaveLength(1);
  });

  it('gives up on a transport failure with KelnConnectionError', async () => {
    const error = await failure(ctx.keln({ maxRetries: 1, fetch: failingFetch(5) }).templates.list());
    expect(error).toBeInstanceOf(KelnConnectionError);
  });

  it.each([
    ['pause', '/pause', async (s: Awaited<ReturnType<typeof ctx.sandbox>>['sandbox']) => await s.pause()],
    ['resume', '/resume', async (s: Awaited<ReturnType<typeof ctx.sandbox>>['sandbox']) => await s.resume()],
    ['setTimeout', '/timeout', async (s: Awaited<ReturnType<typeof ctx.sandbox>>['sandbox']) => await s.setTimeout(60)],
    ['mkdir', '/files/mkdir', async (s: Awaited<ReturnType<typeof ctx.sandbox>>['sandbox']) => await s.files.mkdir('/tmp/d')],
    ['move', '/files/move', async (s: Awaited<ReturnType<typeof ctx.sandbox>>['sandbox']) => await s.files.move('/a', '/b')],
    ['a terminal', '/terminals', async (s: Awaited<ReturnType<typeof ctx.sandbox>>['sandbox']) => await s.terminals.create()],
  ])('raises at once on a POST without a key: %s', async (_name, suffix, call) => {
    const { sandbox } = await ctx.sandbox();
    const path = new RegExp(`/${sandbox.id}${suffix}$`);
    ctx.fake.inject('POST', path, 503, errorBody(503, 'temporarily_unavailable', 'Down.'));
    expect(await failure(call(sandbox))).toMatchObject({ status: 503 });
    expect(ctx.fake.requestsTo('POST', path)).toHaveLength(1);
  });

  it('raises at once on a PATCH and a PUT', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('PATCH', SANDBOX, 503, errorBody(503, 'temporarily_unavailable', 'Down.'));
    ctx.fake.inject('PUT', /\/files$/, 503, errorBody(503, 'temporarily_unavailable', 'Down.'));
    expect(await failure(sandbox.update({ network: {} }))).toMatchObject({ status: 503 });
    expect(await failure(sandbox.files.write('/tmp/a', 'x'))).toMatchObject({ status: 503 });
    expect(ctx.fake.requestsTo('PATCH', SANDBOX)).toHaveLength(1);
    expect(ctx.fake.requestsTo('PUT', /\/files$/)).toHaveLength(1);
  });

  it('raises any other status at once', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('GET', SANDBOX, 403, errorBody(403, 'permission_denied', 'No.'));
    expect(await failure(sandbox.refresh())).toMatchObject({ status: 403, code: 'permission_denied' });
    expect(ctx.fake.requestsTo('GET', SANDBOX)).toHaveLength(2); // the first get, and the refused one
    ctx.fake.inject('POST', CREATE, 402, errorBody(402, 'insufficient_balance', 'Top up.'));
    expect(await failure(ctx.keln().sandboxes.create())).toBeInstanceOf(KelnApiError);
    expect(ctx.fake.requestsTo('POST', CREATE)).toHaveLength(1);
  });
});

describe('idempotency', () => {
  it('retries a create whose answer was lost with the same key, so one sandbox starts', async () => {
    ctx.fake.loseCreateResponses = 1;
    const sandbox = await ctx.keln().sandboxes.create();
    const creates = ctx.fake.requestsTo('POST', CREATE);
    expect(creates).toHaveLength(2);
    expect(creates[0]!.headers['idempotency-key']).toBe(creates[1]!.headers['idempotency-key']);
    expect(creates[0]!.headers['idempotency-key']).toMatch(/^keln-sdk-ts-[0-9a-f-]{36}$/);
    expect(ctx.fake.sandboxes.size).toBe(1);
    expect(sandbox.id).toBe(ctx.fake.only().id);
  });

  it('retries 409 idempotency_key_in_use, and a caller’s own key wins', async () => {
    ctx.fake.inject('POST', CREATE, 409, errorBody(409, 'idempotency_key_in_use', 'Still running.'), 2);
    await ctx.keln().sandboxes.create({ idempotencyKey: 'my-key' });
    expect(ctx.fake.requestsTo('POST', CREATE).map((r) => r.headers['idempotency-key'])).toEqual(['my-key', 'my-key', 'my-key']);
    expect(ctx.fake.sandboxes.size).toBe(1);
  });

  it('waits out idempotency_key_in_use past maxRetries, then gets the sandbox the first request started', async () => {
    // A create whose first answer was lost: the repeat finds its key in use until the first create ends.
    ctx.fake.inject('POST', CREATE, 409, errorBody(409, 'idempotency_key_in_use', 'Still running.'), 8);
    const started = Date.now();
    const sandbox = await ctx.keln().sandboxes.create();
    const creates = ctx.fake.requestsTo('POST', CREATE);
    expect(creates).toHaveLength(9);
    expect(new Set(creates.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(sandbox.id).toBe(ctx.fake.only().id);
    // Five retries wait 0.5 + 1 + 2 + 4 + 5 s: 125 ms at the tests' scale.
    expect(Date.now() - started).toBeGreaterThan(125);
  });

  it('waits out idempotency_key_in_use with maxRetries 0 too, as long as Retry-After says', async () => {
    ctx.fake.inject('POST', CREATE, 409, errorBody(409, 'idempotency_key_in_use', 'Still running.'), 2, { 'retry-after': '20' });
    await ctx.keln({ maxRetries: 0 }).sandboxes.create();
    const [first, second, third] = ctx.fake.requestsTo('POST', CREATE);
    expect(third).toBeDefined();
    // 20 s is 200 ms at the tests' scale.
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(180);
    expect(third!.at - second!.at).toBeGreaterThanOrEqual(180);
  });

  it("ends the wait for a key in use at once with the signal's reason, and asks no more", async () => {
    const { sandbox } = await ctx.sandbox();
    const COMMANDS = /\/commands$/;
    ctx.fake.inject('POST', COMMANDS, 409, errorBody(409, 'idempotency_key_in_use', 'Still starting.'), 10_000);
    const reason = new Error('the caller gave up');
    const caller = new AbortController();
    setTimeout(() => caller.abort(reason), 100);
    expect(await failure(within(2000, sandbox.commands.run('echo a', { signal: caller.signal })))).toBe(reason);
    // A request already on its way when the abort came reaches the fake a moment later; count once it has.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const asked = ctx.fake.requestsTo('POST', COMMANDS).length;
    expect(asked).toBeGreaterThan(1);
    // Still waiting, the SDK would ask again every 50 ms at the tests' scale.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ctx.fake.requestsTo('POST', COMMANDS)).toHaveLength(asked);
  });

  it('raises 409 idempotency_key_reused at once', async () => {
    await ctx.keln().sandboxes.create({ idempotencyKey: 'once', timeoutS: 60 });
    const error = await failure(ctx.keln().sandboxes.create({ idempotencyKey: 'once', timeoutS: 120 }));
    expect(error).toMatchObject({ status: 409, code: 'idempotency_key_reused' });
    expect(ctx.fake.requestsTo('POST', CREATE)).toHaveLength(2);
  });

  it('gives every create and every command its own key', async () => {
    const keln = ctx.keln();
    const sandbox = await keln.sandboxes.create();
    await keln.sandboxes.create();
    await sandbox.commands.run('echo a');
    await sandbox.commands.run('echo a');
    await collect(sandbox.commands.stream('echo a'));
    await sandbox.commands.start('echo a');
    const keys = [...ctx.fake.requestsTo('POST', CREATE), ...ctx.fake.requestsTo('POST', /\/commands$/)].map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(6);
    for (const key of keys) expect(key).toMatch(/^keln-sdk-ts-[0-9a-f-]{36}$/);
    expect(new Set(keys).size).toBe(6);
  });

  it('sends a caller’s key on run, stream and start', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.commands.run('echo a', { idempotencyKey: 'run-key' });
    await collect(sandbox.commands.stream('echo b', { idempotencyKey: 'stream-key' }));
    await sandbox.commands.start('echo c', { idempotencyKey: 'start-key' });
    expect(ctx.fake.requestsTo('POST', /\/commands$/).map((r) => r.headers['idempotency-key'])).toEqual(['run-key', 'stream-key', 'start-key']);
  });

  it('sends a run again with the same key when no answer arrives, and it runs once', async () => {
    const { sandbox } = await ctx.sandbox();
    let runs = 0;
    ctx.fake.programs.set('once-only', async (c) => {
      runs += 1;
      c.stdout('ran\n');
      return 0;
    });
    ctx.fake.loseCommandResponses.set('once-only', 2); // the first send starts it; the first retry is lost too
    expect(await sandbox.commands.run('once-only')).toMatchObject({ exitCode: 0, stdout: 'ran\n' });
    expect(runs).toBe(1);
    const posts = ctx.fake.requestsTo('POST', /\/commands$/);
    expect(posts).toHaveLength(3);
    expect(new Set(posts.map((r) => r.headers['idempotency-key'])).size).toBe(1);
  });

  it('retries a background start the same way, and it runs once', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.loseCommandResponses.set('sleep infinity', 1);
    const command = await sandbox.commands.start('sleep infinity');
    expect(fakeSandbox.commands.size).toBe(1);
    expect(command.id).toBe([...fakeSandbox.commands.keys()][0]);
    expect(ctx.fake.requestsTo('POST', /\/commands$/)).toHaveLength(2);
  });

  it('retries a run the API refused for now, with the same key', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('POST', /\/commands$/, 429, errorBody(429, 'too_many_streams', 'Close one.'), 1, { 'retry-after': '1' });
    ctx.fake.inject('POST', /\/commands$/, 409, errorBody(409, 'idempotency_key_in_use', 'Still starting.'));
    expect(await sandbox.commands.run('echo a')).toMatchObject({ exitCode: 0 });
    expect(ctx.fake.requestsTo('POST', /\/commands$/)).toHaveLength(3);
  });
});
