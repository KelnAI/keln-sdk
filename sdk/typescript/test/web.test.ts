import { afterEach, describe, expect, it, vi } from 'vitest';
import { Keln, KelnApiError, KelnTimeoutError } from '../src/index.js';
import { waitScale } from '../src/util.js';
import { failure, within } from './helpers.js';

const SEARCH = {
  id: 'req_1',
  object: 'web.search',
  query: 'gpu prices',
  results: [{ url: 'https://a.com', title: 'A', content: 'x', published: 'Fri, 06 Nov 2026 10:00:00 GMT' }],
  usage: { searches: 1, cost: 0.01 },
};
const FETCH = {
  id: 'req_2',
  object: 'web.fetch',
  results: [{ url: 'https://a.com', title: 'a.com', content: '# Page' }],
  failed: ['https://b.com'],
  usage: { fetches: 1, cost: 0.01 },
};

type Seen = { url: string; body: unknown; authorization: string | null };

/** A stand-in for api.keln.ai that answers `answers` in order and records each request. */
function client(answers: Response[], options: { apiUrl?: string } = {}): { keln: Keln; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    seen.push({ url: String(input), body: JSON.parse(String(init?.body)), authorization: new Headers(init?.headers).get('authorization') });
    return answers.shift() as Response;
  };
  return { keln: new Keln({ apiKey: 'kn-test', fetch, ...options }), seen };
}

const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

describe('keln.web', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    waitScale.factor = 1;
  });

  it('posts a search to the API address with the key, and only the options given', async () => {
    const { keln, seen } = client([ok(SEARCH), ok(SEARCH)]);
    const result = await keln.web.search('gpu prices');
    expect(seen[0]).toEqual({ url: 'https://api.keln.ai/v1/web/search', body: { query: 'gpu prices' }, authorization: 'Bearer kn-test' });
    expect(result.results[0]?.published).toBe('Fri, 06 Nov 2026 10:00:00 GMT');
    expect(result.usage).toEqual({ searches: 1, cost: 0.01 });
    await keln.web.search('q', { maxResults: 3, allowedDomains: ['a.com'], blockedDomains: ['b.com'], maxAgeHours: 24 });
    expect(seen[1]?.body).toEqual({ query: 'q', max_results: 3, allowed_domains: ['a.com'], blocked_domains: ['b.com'], max_age_hours: 24 });
  });

  it('fetches one URL or several and names what failed', async () => {
    const { keln, seen } = client([ok(FETCH), ok(FETCH)]);
    const one = await keln.web.fetch('https://a.com');
    expect(seen[0]?.body).toEqual({ urls: ['https://a.com'] });
    expect(one.failed).toEqual(['https://b.com']);
    await keln.web.fetch(['https://a.com', 'https://b.com'], { query: 'pricing', maxChars: 1000 });
    expect(seen[1]).toMatchObject({ url: 'https://api.keln.ai/v1/web/fetch', body: { urls: ['https://a.com', 'https://b.com'], query: 'pricing', max_chars: 1000 } });
  });

  it('takes the address from the option or the environment, and leaves sandboxes on theirs', async () => {
    vi.stubEnv('KELN_API_URL', 'https://env.example/');
    const fromEnv = client([ok(SEARCH)]);
    await fromEnv.keln.web.search('q');
    expect(fromEnv.seen[0]?.url).toBe('https://env.example/v1/web/search');
    const fromOption = client([ok(SEARCH)], { apiUrl: 'https://arg.example' });
    await fromOption.keln.web.search('q');
    expect(fromOption.seen[0]?.url).toBe('https://arg.example/v1/web/search');
  });

  it('raises a named refusal with its code', async () => {
    const body = { error: { message: 'unknown field `topic`', type: 'invalid_request_error', code: 'invalid_request' } };
    const { keln } = client([new Response(JSON.stringify(body), { status: 400 })]);
    const error = await keln.web.search('q').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KelnApiError);
    expect((error as KelnApiError).code).toBe('invalid_request');
  });

  it('tries a busy engine again', async () => {
    waitScale.factor = 0.01;
    const busy = { error: { message: 'Web search is unavailable right now.', code: 'web_unavailable' } };
    const { keln, seen } = client([new Response(JSON.stringify(busy), { status: 503 }), ok(SEARCH)]);
    expect((await keln.web.search('q')).id).toBe('req_1');
    expect(seen).toHaveLength(2);
  });

  it('takes a timeout, as an inference call does, and throws KelnTimeoutError past it', async () => {
    // A stand-in that never answers, until the request's signal aborts.
    const fetch: typeof globalThis.fetch = async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    const keln = new Keln({ apiKey: 'kn-test', fetch });
    expect(await failure(within(2000, keln.web.search('q', { timeout: 50 })))).toBeInstanceOf(KelnTimeoutError);
    expect(await failure(within(2000, keln.web.fetch('https://a.com', { timeout: 50 })))).toBeInstanceOf(KelnTimeoutError);
  });
});
