import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Api } from '../src/api.js';
import { Keln, KelnError, VERSION } from '../src/index.js';
import { FAKE_KEY } from './fake-keln.js';
import { failure, useFake } from './helpers.js';

const ctx = useFake();

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  private: boolean;
  dependencies: Record<string, string>;
  engines: { node: string };
};

/** A `fetch` that records the URL and answers an empty list. */
function recordingFetch(urls: string[]): typeof fetch {
  return async (input) => {
    urls.push(String(input));
    return new Response('{"object":"list","data":[]}', { status: 200 });
  };
}

describe('new Keln()', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('throws KelnError without a key', () => {
    vi.stubEnv('KELN_API_KEY', '');
    expect(() => new Keln()).toThrow(KelnError);
    expect(() => new Keln()).toThrow(/KELN_API_KEY/);
    expect(() => new Keln({ apiKey: '' })).toThrow(KelnError);
  });

  it('takes the key and the address from the environment', async () => {
    vi.stubEnv('KELN_API_KEY', FAKE_KEY);
    vi.stubEnv('KELN_SANDBOX_URL', ctx.fake.url);
    expect(await new Keln().templates.list()).toHaveLength(1);
  });

  it('prefers its arguments to the environment', async () => {
    vi.stubEnv('KELN_API_KEY', 'not-this-key');
    vi.stubEnv('KELN_SANDBOX_URL', 'http://127.0.0.1:1');
    expect(await new Keln({ apiKey: FAKE_KEY, baseUrl: ctx.fake.url }).templates.list()).toHaveLength(1);
  });

  it('defaults to https://sandbox.keln.ai, and drops a trailing slash', async () => {
    vi.stubEnv('KELN_SANDBOX_URL', '');
    const urls: string[] = [];
    await new Keln({ apiKey: 'k', fetch: recordingFetch(urls) }).templates.list();
    await new Keln({ apiKey: 'k', fetch: recordingFetch(urls), baseUrl: 'http://example.test//' }).templates.list();
    expect(urls).toEqual(['https://sandbox.keln.ai/v1/sandbox-templates', 'http://example.test/v1/sandbox-templates']);
  });

  it('sends every call with the key and its User-Agent, through an injected fetch', async () => {
    const seen: Headers[] = [];
    const keln = ctx.keln({
      fetch: async (input, init) => {
        seen.push(new Headers(init?.headers));
        return await fetch(input, init);
      },
    });
    await keln.templates.list();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.get('authorization')).toBe(`Bearer ${FAKE_KEY}`);
    expect(seen[0]?.get('user-agent')).toBe(`keln-sdk-typescript/${VERSION}`);
    expect(ctx.fake.requests[0]?.headers['user-agent']).toBe(`keln-sdk-typescript/${VERSION}`);
  });

  it('opens a secure socket for a secure address', () => {
    const socket = new Api({ apiKey: 'k', baseUrl: 'https://sandbox.keln.invalid' }).webSocket('/v1/x/ws');
    socket.on('error', () => {}); // terminating it mid-connect reports one
    expect(socket.url).toBe('wss://sandbox.keln.invalid/v1/x/ws');
    socket.terminate();
  });

  it('throws KelnError for an address that is not an http or https URL, and sends nothing', () => {
    const urls: string[] = [];
    for (const baseUrl of ['sandbox.keln.ai', 'ftp://sandbox.keln.ai', 'not a url']) {
      expect(() => new Keln({ apiKey: 'k', baseUrl, fetch: recordingFetch(urls) }), baseUrl).toThrow(KelnError);
    }
    expect(() => new Keln({ apiKey: 'k', apiUrl: 'api.keln.ai' })).toThrow('apiUrl (or KELN_API_URL) must be an http or https URL.');
    vi.stubEnv('KELN_SANDBOX_URL', 'sandbox.keln.ai');
    expect(() => new Keln({ apiKey: 'k' })).toThrow('baseUrl (or KELN_SANDBOX_URL) must be an http or https URL.');
    expect(urls).toEqual([]);
  });

  it('sends every HTTP request through an injected fetch, and a terminal’s socket straight to baseUrl', async () => {
    const fake = ctx.fake.addSandbox();
    const seen: string[] = [];
    const keln = ctx.keln({
      fetch: async (input, init) => {
        seen.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
        return await fetch(input, init);
      },
    });
    const sandbox = await keln.sandboxes.get(fake.id);
    const terminal = await sandbox.terminals.create({ command: 'cat' });
    const socket = await terminal.attach();
    await socket.close();
    expect(seen).toEqual([`GET /v1/sandboxes/${fake.id}`, `POST /v1/sandboxes/${fake.id}/terminals`]);
    expect(ctx.fake.requestsTo('WS', /\/ws$/)).toHaveLength(1);
  });

  it('has the defaults the README gives', () => {
    expect(new Api({ apiKey: 'k' })).toMatchObject({ maxRetries: 5, streamIdleTimeoutMs: 45_000, maxReattachAttempts: 5 });
  });

  it('keeps the guards the package promises', () => {
    expect(VERSION).toBe(packageJson.version);
    expect('private' in packageJson).toBe(false);
    // ws, and its types: the published declarations import it, so a strict customer build needs them (the release
    // check type-checks a customer project with skipLibCheck off).
    expect(Object.keys(packageJson.dependencies)).toEqual(['@types/ws', 'ws']);
    expect(packageJson.engines.node).toBe('>=22');
  });
});

describe('keln.templates', () => {
  it('lists the templates, each with raw', async () => {
    ctx.fake.templates.push({ object: 'sandbox_template', name: 'big', cpu: 8, memory_mb: 32768, disk_mb: 20480 });
    const templates = await ctx.keln().templates.list();
    expect(templates.map((t) => [t.name, t.cpu, t.memoryMb, t.diskMb])).toEqual([
      ['base', 1, 1024, 10240],
      ['big', 8, 32768, 20480],
    ]);
    expect(templates[0]?.raw.memory_mb).toBe(1024);
  });

  it('raises for a bad key', async () => {
    expect(await failure(ctx.keln({ apiKey: 'wrong' }).templates.list())).toMatchObject({ status: 401, code: 'invalid_api_key' });
  });
});

describe('the text the package ships', () => {
  const root = new URL('../', import.meta.url);
  const files = ['README.md', 'CHANGELOG.md', ...readdirSync(new URL('src/', root)).map((name) => `src/${name}`)];
  const read = (file: string): string => readFileSync(new URL(file, root), 'utf8');

  it('ships what package.json lists, its changelog first among the papers, at this version', () => {
    const pkg = JSON.parse(read('package.json')) as { files: string[]; version: string; repository: unknown };
    expect(pkg.files).toEqual(['dist/**/*', 'src', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE']);
    // npm publishes with provenance only for the repository package.json names, letter for letter.
    expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/KelnAI/keln-sdk.git', directory: 'sdk/typescript' });
    const first = read('CHANGELOG.md').split('\n').find((line) => line.startsWith('## '));
    expect(first?.split(' ')[1]).toBe(pkg.version);
  });

  it('has no em-dashes', () => {
    for (const file of files) expect(read(file).includes('\u2014'), file).toBe(false);
  });

  it('says, in the README and on the option, that terminal sockets do not go through `fetch`', () => {
    const row = read('README.md')
      .split('\n')
      .find((line) => line.startsWith('| `fetch` |'));
    expect(row).toContain(
      'A `fetch` that every HTTP request goes through. Use it for tests and proxies. ' +
        'Terminal sockets do not use it: they connect to `baseUrl` directly.',
    );
    expect(read('src/api.ts').replace(/\s*\*\s*/g, ' ')).toContain(
      'A `fetch` to send every HTTP request through (tests, proxies). Terminal sockets connect to `baseUrl` directly.',
    );
  });

  const CREDIT = '// Portions adapted from openai-node (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.';
  const ADAPTED = ['src/errors.ts', 'src/inference.ts', 'src/retry.ts', 'src/streaming.ts', 'src/uploads.ts'];

  it('credits adapted code in the first line of each file that holds it, and NOTICE names the source', () => {
    for (const file of [...ADAPTED, 'test/inference.test.ts']) expect(read(file).split('\n')[0], file).toBe(CREDIT);
    const credited = files.filter((file) => file.startsWith('src/') && read(file).includes(CREDIT));
    expect(credited.sort()).toEqual(ADAPTED);
    for (const file of credited) expect(read(file).split(CREDIT).length, file).toBe(2); // once, as the first line
    const notice = read('NOTICE');
    expect(notice).toContain('adapted from openai-node (https://github.com/openai/openai-node)');
    expect(notice).toContain('Copyright 2026 OpenAI, licensed under the Apache License, Version 2.0');
  });
});
