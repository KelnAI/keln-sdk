import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Keln, KelnApiError, KelnConnectionError, KelnError } from '../src/index.js';
import { errorBody, FAKE_KEY } from './fake-keln.js';
import { failure, useFake } from './helpers.js';

const ctx = useFake();

const SANDBOX = /^\/v1\/sandboxes\/sbx_[a-z0-9]{20}$/;

/** A client whose calls get `status` and `body`, from a `fetch` that never goes out. */
function answering(status: number, body: string, headers: Record<string, string> = {}): Keln {
  return new Keln({
    apiKey: 'secret-key-1234',
    maxRetries: 0,
    fetch: async () => new Response(body, { status, headers }),
  });
}

/** Every way an exception reaches a log. */
function everyTextOf(error: unknown): string {
  const e = error as Error;
  return [String(e), e.message, e.stack, inspect(e, { depth: 10, showHidden: true }), JSON.stringify(e)].join('\n');
}

describe('KelnApiError', () => {
  it('carries the status, every field of the error, and the whole body', async () => {
    const { sandbox } = await ctx.sandbox();
    const body = errorBody(400, 'invalid_parameter', 'The working directory (cwd) does not exist.', 'cwd');
    ctx.fake.inject('POST', /\/commands$/, 400, body, 1, { 'retry-after': '7' });
    const error = (await failure(sandbox.commands.run('pwd'))) as KelnApiError;
    expect(error).toBeInstanceOf(KelnApiError);
    expect(error).toBeInstanceOf(KelnError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('BadRequestError'); // the class named for its status, a KelnApiError
    expect(error.status).toBe(400);
    expect(error.code).toBe('invalid_parameter');
    expect(error.type).toBe('invalid_request_error');
    expect(error.param).toBe('cwd');
    expect(error.message).toBe('The working directory (cwd) does not exist.');
    expect(error.retryAfter).toBe(7);
    expect(error.body).toBe(body);
  });

  it('keeps fields the API adds later in the body', async () => {
    const body = JSON.stringify({ error: { type: 'x', code: 'y', message: 'z', param: null, hint: 'new' }, trace: 'abc' });
    const error = (await failure(answering(400, body).templates.list())) as KelnApiError;
    expect(error.body).toBe(body);
    expect(error.code).toBe('y');
    expect(error.param).toBeUndefined();
  });

  it('turns a body without the API’s shape into a message, and keeps all of it', async () => {
    const page = `<html>${'x'.repeat(5000)}</html>`;
    const error = (await failure(answering(502, page).templates.list())) as KelnApiError;
    expect(error.status).toBe(502);
    expect(error.code).toBeUndefined();
    expect(error.message).toBe(page.slice(0, 2000));
    expect(error.body).toBe(page);
  });

  it('names the status of an empty answer', async () => {
    const error = (await failure(answering(503, '').templates.list())) as KelnApiError;
    expect(error.message).toContain('503');
    expect(error.body).toBe('');
  });

  it('still raises the status when the error’s body breaks off', async () => {
    const keln = new Keln({
      apiKey: 'k',
      maxRetries: 0,
      fetch: async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new TypeError('terminated'));
          },
        });
        return new Response(body, { status: 403 });
      },
    });
    const error = (await failure(keln.templates.list())) as KelnApiError;
    expect(error).toBeInstanceOf(KelnApiError);
    expect(error.status).toBe(403);
    expect(error.body).toBe('');
  });

  it('ignores a Retry-After that is not a number of seconds', async () => {
    const headers = { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' };
    const error = (await failure(answering(503, errorBody(503, 'x', 'y'), headers).templates.list())) as KelnApiError;
    expect(error.retryAfter).toBeUndefined();
  });

  it('does not follow a redirect, which would send the key to another address', async () => {
    let followed = false;
    const target = createServer((_req, res) => {
      followed = true;
      res.end('{}');
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const location = `http://127.0.0.1:${(target.address() as AddressInfo).port}/`;
    ctx.fake.inject('GET', /sandbox-templates/, 302, '', 1, { location });
    try {
      const error = await failure(ctx.keln().templates.list());
      expect(error).toBeInstanceOf(KelnApiError);
      expect(error).toMatchObject({ status: 302 });
      expect(followed).toBe(false);
    } finally {
      target.close();
    }
  });

  it('keeps the answer’s headers and the API’s id for the request', async () => {
    const { sandbox } = await ctx.sandbox();
    const missing = (await failure(sandbox.files.read('/no/such/file'))) as KelnApiError;
    expect(missing.headers).toBeInstanceOf(Headers);
    expect(missing.headers?.get('content-type')).toBe('application/json');
    const body = errorBody(429, 'rate_limited', 'Slow down.');
    ctx.fake.inject('GET', SANDBOX, 429, body, 1, { 'x-keln-request-id': 'req_abc', 'retry-after': '0' });
    const limited = (await failure(ctx.keln({ maxRetries: 0 }).sandboxes.get(sandbox.id))) as KelnApiError;
    expect(limited).toMatchObject({ status: 429, code: 'rate_limited', requestId: 'req_abc', retryAfter: 0 });
    expect(limited.headers?.get('x-keln-request-id')).toBe('req_abc');
  });

  it('keeps the headers and the request id of a refused terminal socket', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create();
    ctx.fake.inject('WS', /\/ws$/, 403, errorBody(403, 'permission_denied', 'No.'), 1, { 'x-keln-request-id': 'req_ws' });
    const refused = (await failure(terminal.attach())) as KelnApiError;
    expect(refused).toMatchObject({ status: 403, code: 'permission_denied', requestId: 'req_ws' });
    expect(refused.headers?.get('content-type')).toBe('application/json');
  });

  it('raises for a success that is not a JSON object, with the body', async () => {
    const error = (await failure(answering(200, '<html>ok</html>').templates.list())) as KelnApiError;
    expect(error).toBeInstanceOf(KelnApiError);
    expect(error.status).toBe(200);
    expect(error.body).toBe('<html>ok</html>');
    expect(await failure(answering(200, 'null').templates.list())).toBeInstanceOf(KelnApiError);
  });
});

describe('KelnConnectionError', () => {
  it('raises for an API that cannot be reached, with the cause', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    const keln = new Keln({ apiKey: FAKE_KEY, baseUrl: `http://127.0.0.1:${port}`, maxRetries: 0 });
    const error = (await failure(keln.templates.list())) as KelnConnectionError;
    expect(error).toBeInstanceOf(KelnConnectionError);
    expect(error).toBeInstanceOf(KelnError);
    expect(error.name).toBe('KelnConnectionError');
    expect(error.message).toContain('ECONNREFUSED');
    expect(error.cause).toBeInstanceOf(TypeError);
  });
});

describe('the key', () => {
  const KEY = 'secret-key-1234';

  it('is not in an API error, even when the answer echoes it', async () => {
    const body = errorBody(400, 'x', `Bad header: Bearer ${KEY}`);
    const error = (await failure(answering(400, body).templates.list())) as KelnApiError;
    expect(error.message).toContain('[redacted]');
    expect(everyTextOf(error)).not.toContain(KEY);
    expect(error.body).not.toContain(KEY);
  });

  it('is not in an answer of another shape that echoes it', async () => {
    const error = (await failure(answering(502, `authorization: Bearer ${KEY}`).templates.list())) as KelnApiError;
    expect(everyTextOf(error)).not.toContain(KEY);
  });

  it('is not in a success that cannot be read', async () => {
    const error = await failure(answering(200, `Bearer ${KEY}`).templates.list());
    expect(everyTextOf(error)).not.toContain(KEY);
  });

  it('is not in a connection error, nor in its cause', async () => {
    const keln = new Keln({
      apiKey: KEY,
      maxRetries: 0,
      fetch: async () => {
        throw new TypeError(`request with Bearer ${KEY} failed`, { cause: new Error(`header ${KEY}`) });
      },
    });
    const error = await failure(keln.templates.list());
    expect(error).toBeInstanceOf(KelnConnectionError);
    expect(everyTextOf(error)).not.toContain(KEY);
    expect((error as Error).cause).toBeUndefined();
  });

  it('is not in a stream’s error event, nor in an event that cannot be read', async () => {
    const { id } = ctx.fake.addSandbox();
    let body = '';
    const keln = new Keln({
      apiKey: FAKE_KEY,
      baseUrl: ctx.fake.url,
      fetch: async (input, init) => {
        if (init?.method !== 'POST') return await fetch(input, init);
        return new Response(body, { status: 200 });
      },
    });
    const sandbox = await keln.sandboxes.get(id);
    for (const event of [`event: error\ndata: {"error":{"code":"x","message":"Bearer ${FAKE_KEY}"}}\n\n`, `event: exit\ndata: "${FAKE_KEY}"\n\n`]) {
      body = event;
      const error = await failure(sandbox.commands.run('echo a'));
      expect(error).toBeInstanceOf(KelnApiError);
      expect(everyTextOf(error)).not.toContain(FAKE_KEY);
    }
  });

  it('is not in any object the SDK hands out', async () => {
    ctx.fake.programs.set('forever', async (c) => await c.killed.then(() => 0));
    const keln = ctx.keln();
    const sandbox = await keln.sandboxes.create();
    const command = await sandbox.commands.start('forever');
    const terminal = await sandbox.terminals.create();
    const socket = await terminal.attach();
    const image = await sandbox.snapshot();
    const everything = [keln, sandbox, sandbox.commands, sandbox.files, sandbox.terminals, command, terminal, socket, keln.sandboxImages, image];
    for (const object of everything) {
      expect(inspect(object, { depth: 20, showHidden: true, getters: true })).not.toContain(FAKE_KEY);
      expect(JSON.stringify(object) ?? '').not.toContain(FAKE_KEY);
      expect(String(object)).not.toContain(FAKE_KEY);
    }
    await socket.close();
  });

  it('is not in the error of a refused terminal socket', async () => {
    const { sandbox } = await ctx.sandbox();
    const terminal = await sandbox.terminals.create();
    ctx.fake.inject('WS', /\/ws$/, 403, errorBody(403, 'x', `Bearer ${FAKE_KEY}`));
    const error = await failure(terminal.attach());
    expect(error).toBeInstanceOf(KelnApiError);
    expect(everyTextOf(error)).not.toContain(FAKE_KEY);
  });
});

describe('a refused read still raises the API’s error', () => {
  it('after a retry', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('GET', SANDBOX, 503, errorBody(503, 'temporarily_unavailable', 'Again.'));
    ctx.fake.inject('GET', SANDBOX, 404, errorBody(404, 'sandbox_not_found', 'No such sandbox.'));
    expect(await failure(sandbox.refresh())).toMatchObject({ status: 404, code: 'sandbox_not_found' });
  });
});
