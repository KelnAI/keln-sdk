import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { Api } from '../src/api.js';
import { Files, KelnApiError, KelnConnectionError } from '../src/index.js';
import { collect, eventually, failure, text, useFake } from './helpers.js';

const ctx = useFake();

describe('files', () => {
  it('writes and reads exact bytes', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    const bytes = new Uint8Array(70_000).map((_, i) => (i * 7 + (i >> 8)) % 256);
    const written = await sandbox.files.write('/tmp/blob.bin', bytes);
    expect(written).toMatchObject({ object: 'file', path: '/tmp/blob.bin', size: bytes.length });
    expect(written.raw.size).toBe(bytes.length);
    expect(fakeSandbox.files.get('/tmp/blob.bin')).toEqual(bytes);
    expect(await sandbox.files.read('/tmp/blob.bin')).toEqual(bytes);
    const put = ctx.fake.requestsTo('PUT', /\/files$/)[0];
    expect(put?.headers['content-type']).toBe('application/octet-stream');
    expect(put?.query.get('path')).toBe('/tmp/blob.bin');
  });

  it('writes text as UTF-8 and reads it back, a byte order mark included', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    await sandbox.files.write('/tmp/a.txt', '﻿héllo\n');
    expect(fakeSandbox.files.get('/tmp/a.txt')).toEqual(new TextEncoder().encode('﻿héllo\n'));
    expect(await sandbox.files.readText('/tmp/a.txt')).toBe('﻿héllo\n');
  });

  it('writes a ReadableStream, an async iterable and a Node stream as they come', async () => {
    const { sandbox } = await ctx.sandbox();
    const encoder = new TextEncoder();
    await sandbox.files.write(
      '/tmp/web',
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode('one\n'));
          c.enqueue(encoder.encode('two\n'));
          c.close();
        },
      }),
    );
    expect(await sandbox.files.readText('/tmp/web')).toBe('one\ntwo\n');
    async function* chunks(): AsyncGenerator<Uint8Array> {
      yield encoder.encode('three\n');
      yield encoder.encode('four\n');
    }
    expect((await sandbox.files.write('/tmp/iterable', chunks())).size).toBe(11);
    await sandbox.files.write('/tmp/node', Readable.from([Buffer.from('five\n')]));
    expect(await sandbox.files.readText('/tmp/node')).toBe('five\n');
  });

  it('holds no limit of its own on file size', async () => {
    const { sandbox } = await ctx.sandbox();
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    async function* big(): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 32; i++) yield chunk;
    }
    const written = await sandbox.files.write('/tmp/big', big());
    expect(written.size).toBe(32 * chunk.length);
    expect((await sandbox.files.read('/tmp/big')).length).toBe(32 * chunk.length);
    let total = 0;
    for await (const piece of sandbox.files.stream('/tmp/big')) total += piece.length;
    expect(total).toBe(32 * chunk.length);
  }, 30_000);

  it('stream iterates a file’s chunks, and stops when the caller stops', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    fakeSandbox.files.set('/tmp/a', new TextEncoder().encode('hello'));
    expect(text(Buffer.concat(await collect(sandbox.files.stream('/tmp/a'))))).toBe('hello');
    fakeSandbox.files.set('/tmp/big', new Uint8Array(8 * 1024 * 1024));
    for await (const piece of sandbox.files.stream('/tmp/big')) {
      expect(piece.length).toBeGreaterThan(0);
      break;
    }
  });

  it('stream raises KelnConnectionError when the file’s answer breaks', async () => {
    const { sandbox } = await ctx.sandbox();
    const keln = ctx.keln({
      fetch: async (input, init) => {
        if (!String(input).includes('/files')) return await fetch(input, init);
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new TypeError('terminated'));
          },
        });
        return new Response(body, { status: 200 });
      },
    });
    const again = await keln.sandboxes.get(sandbox.id);
    expect(await failure(collect(again.files.stream('/tmp/a')))).toBeInstanceOf(KelnConnectionError);
  });

  it('raises the API’s errors, as they are', async () => {
    const { sandbox } = await ctx.sandbox();
    const missing = await failure(sandbox.files.read('/tmp/none'));
    expect(missing).toBeInstanceOf(KelnApiError);
    expect(missing).toMatchObject({ status: 404, code: 'file_not_found', param: 'path' });
    expect(await failure(collect(sandbox.files.stream('/tmp/none')))).toMatchObject({ code: 'file_not_found' });
    expect(await failure(sandbox.files.write('/tmp', 'x'))).toMatchObject({ status: 409, code: 'is_a_directory' });
    expect(await failure(sandbox.files.read('relative'))).toMatchObject({ status: 400, code: 'invalid_path' });
    expect(await failure(sandbox.files.delete('/tmp'))).toMatchObject({ code: 'is_a_directory' });
  });

  it('lists a directory', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.files.write('/tmp/d/a.txt', 'abc');
    await sandbox.files.mkdir('/tmp/d/sub');
    const entries = await sandbox.files.list('/tmp/d');
    expect(entries.map((e) => [e.name, e.path, e.type, e.size, e.modifiedAt])).toEqual([
      ['sub', '/tmp/d/sub', 'dir', null, null],
      ['a.txt', '/tmp/d/a.txt', 'file', 3, 1],
    ]);
    expect(entries[1]?.raw.modified_at).toBe(1);
  });

  it('stats a path', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.files.write('/tmp/a.txt', 'abc');
    expect(await sandbox.files.stat('/tmp/a.txt')).toMatchObject({ object: 'file_stat', path: '/tmp/a.txt', type: 'file', size: 3, modifiedAt: 1 });
    expect((await sandbox.files.stat('/tmp')).type).toBe('dir');
    expect(await failure(sandbox.files.stat('/tmp/none'))).toMatchObject({ code: 'file_not_found' });
  });

  it('deletes a file', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    await sandbox.files.write('/tmp/a.txt', 'abc');
    expect(await sandbox.files.delete('/tmp/a.txt')).toBeUndefined();
    expect(fakeSandbox.files.has('/tmp/a.txt')).toBe(false);
  });

  it('makes a directory and its parents', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    expect(await sandbox.files.mkdir('/srv/a/b')).toMatchObject({ object: 'file_stat', path: '/srv/a/b', type: 'dir' });
    expect(fakeSandbox.isDir('/srv/a')).toBe(true);
    expect(JSON.parse(ctx.fake.requestsTo('POST', /\/mkdir$/)[0]!.body.toString())).toEqual({ path: '/srv/a/b' });
    await sandbox.files.write('/tmp/f', 'x');
    expect(await failure(sandbox.files.mkdir('/tmp/f'))).toMatchObject({ status: 409, code: 'not_a_directory' });
  });

  it('moves a file, and overwrites only when asked', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    await sandbox.files.write('/tmp/a', 'a');
    await sandbox.files.write('/tmp/b', 'b');
    expect(await failure(sandbox.files.move('/tmp/a', '/tmp/b'))).toMatchObject({ status: 409, code: 'path_exists' });
    expect(await sandbox.files.move('/tmp/a', '/tmp/b', { overwrite: true })).toMatchObject({ path: '/tmp/b', type: 'file' });
    expect(fakeSandbox.files.has('/tmp/a')).toBe(false);
    expect(await sandbox.files.readText('/tmp/b')).toBe('a');
    expect(ctx.fake.requestsTo('POST', /\/move$/).map((r) => JSON.parse(r.body.toString()))).toEqual([
      { from: '/tmp/a', to: '/tmp/b' },
      { from: '/tmp/a', to: '/tmp/b', overwrite: true },
    ]);
  });

  it('encodes a path with spaces and symbols', async () => {
    const { sandbox } = await ctx.sandbox();
    const path = '/tmp/a b+c&d=é.txt';
    await sandbox.files.write(path, 'x');
    expect(await sandbox.files.readText(path)).toBe('x');
    expect(ctx.fake.requestsTo('PUT', /\/files$/)[0]?.query.get('path')).toBe(path);
  });
});

describe('a write that fails', () => {
  const REFUSED = JSON.stringify({ error: { type: 'conflict_error', code: 'sandbox_paused', message: 'The sandbox is paused. Resume it first.', param: null } });

  /** A sandbox reached through `fetch`, which answers a write with `answer` and everything else from the fake. */
  async function writingThrough(answer: (init: RequestInit | undefined) => Promise<Response>) {
    const fake = ctx.fake.addSandbox();
    const keln = ctx.keln({
      fetch: async (input, init) => (init?.method === 'PUT' ? await answer(init) : await fetch(input, init)),
    });
    return await keln.sandboxes.get(fake.id);
  }

  /** A stream that delivers one chunk and then waits, and says when it is cancelled. */
  function waitingStream(): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, cancelled: () => cancelled };
  }

  it('cancels the caller’s stream when the API refuses it before reading the body', async () => {
    const sandbox = await writingThrough(async () => new Response(REFUSED, { status: 409 }));
    const { stream, cancelled } = waitingStream();
    expect(await failure(sandbox.files.write('/tmp/a', stream))).toMatchObject({ status: 409, code: 'sandbox_paused' });
    await eventually(() => cancelled());
  });

  it('cancels the caller’s stream when the connection breaks during the body', async () => {
    const sandbox = await writingThrough(async (init) => {
      const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
      await reader.read(); // the first chunk goes out, then the connection breaks
      throw new TypeError('fetch failed', { cause: new Error('write EPIPE') });
    });
    const { stream, cancelled } = waitingStream();
    expect(await failure(sandbox.files.write('/tmp/a', stream))).toBeInstanceOf(KelnConnectionError);
    await eventually(() => cancelled());
  });

  it('closes a file it reads from, even one that never sent a byte', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keln-'));
    const path = join(dir, 'big.bin');
    writeFileSync(path, new Uint8Array(1024 * 1024));
    const sandbox = await writingThrough(async () => new Response(REFUSED, { status: 409 }));
    const file = createReadStream(path);
    expect(await failure(sandbox.files.write('/tmp/a', file))).toMatchObject({ code: 'sandbox_paused' });
    await eventually(() => file.closed);
    rmSync(dir, { recursive: true, force: true });
  });

  it('closes the file on a real refusal before the body, through Node’s fetch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keln-'));
    const path = join(dir, 'big.bin');
    writeFileSync(path, new Uint8Array(8 * 1024 * 1024));
    // An API that refuses at once, unread body and all, and closes the connection soon after, as a server does with
    // a body it will not read.
    const server = createServer((req, res) => {
      res.writeHead(409, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(REFUSED) });
      res.end(REFUSED);
      setTimeout(() => req.socket.destroy(), 50);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const api = new Api({ apiKey: 'k', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      const files = new Files(api, 'sbx_aaaaaaaaaaaaaaaaaaaa');
      const file = createReadStream(path);
      expect(await failure(files.write('/tmp/a', file))).toMatchObject({ status: 409 });
      await eventually(() => file.closed);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a stream alone when the write succeeds', async () => {
    const { sandbox } = await ctx.sandbox();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ok'));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    expect((await sandbox.files.write('/tmp/a', stream)).size).toBe(2);
    expect(cancelled).toBe(false);
  });
});
