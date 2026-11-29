// Portions adapted from openai-node (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiPromise,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  InternalServerError,
  Keln,
  KelnApiError,
  KelnConnectionError,
  KelnError,
  KelnTimeoutError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  Stream,
  UnprocessableEntityError,
  toFile,
  type ChatCompletionChunk,
  type ChatCompletionCreateParams,
  type ImageStreamEvent,
  type Usage,
} from '../src/index.js';
import { platformHeaders, retryDelayMs, shouldRetry } from '../src/retry.js';
import { waitScale } from '../src/util.js';
import { collect, eventually, failure, streamOf, within } from './helpers.js';

const KEY = 'kn-test-key';
const API = 'https://api.keln.ai';

type Seen = { url: string; method: string; headers: Headers; body: unknown; form?: FormData };
type Answer = Response | Error | ((seen: Seen) => Response);

/** A `fetch` that answers each request with the next of `answers`, keeping every request in `seen`. */
function scripted(seen: Seen[], answers: Answer[]): typeof fetch {
  return async (input, init = {}) => {
    const request: Seen = {
      url: String(input),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers as Record<string, string>),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      ...(init.body instanceof FormData && { form: init.body }),
    };
    seen.push(request);
    const answer = answers.shift();
    if (answer === undefined) throw new Error('no answer scripted');
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer(request) : answer;
  };
}

const ok = (body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'x-keln-request-id': 'req-ok', ...headers } });

const error = (status: number, code?: string, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ error: { message: 'Something went wrong.', type: 'keln_error', ...(code !== undefined && { code }) } }), {
    status,
    headers: { 'content-type': 'application/json', 'x-keln-request-id': `req-${status}`, ...headers },
  });

function sse(events: unknown[], options: { done?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const e of events) {
    out.push(': keepalive\n\n');
    if (Array.isArray(e)) out.push(`event: ${e[0]}\ndata: ${JSON.stringify(e[1])}\n\n`);
    else out.push(`data: ${JSON.stringify(e)}\n\n`);
  }
  if (options.done !== false) out.push('data: [DONE]\n\n');
  return out;
}

const streamed = (chunks: string[]): Response =>
  new Response(streamOf(...chunks), { headers: { 'content-type': 'text/event-stream', 'x-keln-request-id': 'req-stream' } });

/** A body that delivers `chunks` and then drops, the way a reset connection reads in `fetch`. */
function dropping(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.error(new TypeError('terminated', { cause: new Error('read ECONNRESET') }));
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'x-keln-request-id': 'req-stream' } });
}

const COMPLETION = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  model: 'test/chat',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Paris.' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11, cost: 0.0000123 },
};
const MESSAGES = [{ role: 'user', content: 'Capital of France?' }];

const chunk = (content?: string, finish: string | null = null) => ({
  id: 'chatcmpl-1',
  object: 'chat.completion.chunk',
  model: 'test/chat',
  choices: [{ index: 0, delta: content === undefined ? {} : { content }, finish_reason: finish }],
});

const INTERRUPTED = {
  id: 'chatcmpl-keln',
  object: 'chat.completion.chunk',
  model: 'test/chat',
  choices: [{ index: 0, delta: {}, finish_reason: 'error' }],
  error: { message: 'Serving capacity was lost mid-response and could not be recovered.', type: 'keln_error', code: 'stream_interrupted' },
};

function client(seen: Seen[], answers: Answer[], options: { maxRetries?: number } = {}): Keln {
  return new Keln({ apiKey: KEY, fetch: scripted(seen, answers), ...options });
}

/**
 * A `fetch` whose answer streams `chunks` and then stays open, its body ending with the request signal's reason when
 * that aborts, the way Node's `fetch` ends one.
 */
function openStream(chunks: string[]): typeof fetch {
  return async (_input, init = {}) => {
    const signal = init.signal as AbortSignal;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };
}

/** A local HTTP server that answers every request with `answer`, and its address. */
async function serving(answer: (res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    req.resume();
    answer(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Everything a stream yields before it throws, and what it throws. */
async function readUntilThrown<T>(stream: AsyncIterable<T>): Promise<{ got: T[]; thrown: unknown }> {
  const got: T[] = [];
  try {
    for await (const item of stream) got.push(item);
  } catch (thrown) {
    return { got, thrown };
  }
  return { got, thrown: undefined };
}

beforeEach(() => {
  waitScale.factor = 0.001;
});
afterEach(() => {
  waitScale.factor = 1;
});

describe('chat completions', () => {
  it('posts the body to the API address and reads the answer', async () => {
    const seen: Seen[] = [];
    const completion = await client(seen, [ok(COMPLETION)]).chat.completions.create({ model: 'test/chat', messages: MESSAGES });
    const request = seen[0]!;
    expect([request.method, request.url]).toEqual(['POST', `${API}/v1/chat/completions`]);
    expect(request.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(request.headers.get('x-keln-retry-count')).toBe('0');
    expect(request.headers.get('x-keln-lang')).toBe('js');
    expect(request.body).toEqual({ model: 'test/chat', messages: MESSAGES });
    expect(completion.choices[0]!.message.content).toBe('Paris.');
    expect(completion.usage?.cost).toBe(0.0000123);
    expect(completion._request_id).toBe('req-ok');
    expect(JSON.parse(JSON.stringify(completion))).toEqual(COMPLETION); // `_request_id` stays out of the JSON
  });

  it('sends every other field, header and query parameter unchanged', async () => {
    const seen: Seen[] = [];
    const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }];
    await client(seen, [ok(COMPLETION)]).chat.completions.create(
      { model: 'test/chat', messages: MESSAGES, temperature: 0.2, tools, reasoning_effort: 'low', keln_continuation: false },
      { headers: { 'x-keln-trace': 't1' }, query: { debug: '1' } },
    );
    expect(seen[0]!.body).toEqual({ model: 'test/chat', messages: MESSAGES, temperature: 0.2, tools, reasoning_effort: 'low', keln_continuation: false });
    expect(seen[0]!.headers.get('x-keln-trace')).toBe('t1');
    expect(new URL(seen[0]!.url).searchParams.get('debug')).toBe('1');
  });

  it('streams chunks to [DONE], keepalive comments skipped', async () => {
    const seen: Seen[] = [];
    const stream = await client(seen, [streamed(sse([chunk('Pa'), chunk('ris.'), chunk(undefined, 'stop')]))]).chat.completions.create({
      model: 'test/chat',
      messages: MESSAGES,
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(stream).toBeInstanceOf(Stream);
    const chunks = await collect<ChatCompletionChunk>(stream);
    expect(seen[0]!.headers.get('accept')).toBe('text/event-stream');
    expect((seen[0]!.body as { stream: boolean }).stream).toBe(true);
    expect(stream.requestId).toBe('req-stream');
    expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toBe('Paris.');
  });

  it("throws Keln's stream_interrupted code after the delivered text", async () => {
    const stream = await client([], [streamed(sse([chunk('Par'), INTERRUPTED, chunk(undefined, 'error')]))]).chat.completions.create({
      model: 'test/chat',
      messages: MESSAGES,
      stream: true,
    });
    const got: ChatCompletionChunk[] = [];
    let thrown: unknown;
    try {
      for await (const c of stream) got.push(c);
    } catch (e) {
      thrown = e;
    }
    expect(got.map((c) => c.choices[0]?.delta.content)).toEqual(['Par']);
    expect(thrown).toBeInstanceOf(KelnApiError);
    expect((thrown as KelnApiError).code).toBe('stream_interrupted');
    expect((thrown as KelnApiError).status).toBeUndefined();
    expect((thrown as KelnApiError).requestId).toBe('req-stream');
  });

  it('throws a connection error when a started stream drops, and never sends it again', async () => {
    const seen: Seen[] = [];
    const stream = await client(seen, [dropping(sse([chunk('Pa')], { done: false }))]).chat.completions.create({
      model: 'test/chat',
      messages: MESSAGES,
      stream: true,
    });
    await expect(collect(stream)).rejects.toBeInstanceOf(KelnConnectionError);
    expect(seen).toHaveLength(1);
  });

  it('ends a stream without [DONE] where its body ends', async () => {
    const stream = await client([], [streamed(sse([chunk('Pa')], { done: false }))]).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    const chunks = await collect<ChatCompletionChunk>(stream);
    expect(chunks.map((c) => c.choices[0]?.delta.content)).toEqual(['Pa']);
  });

  // A real cut of the chunked answer: fetch reports it, so it throws without the stream's own check.
  it.each([
    // the connection closes in the same instant as the last write, and the body never ends
    [
      'a close with the last bytes',
      (res: ServerResponse, data: string) => {
        res.write(data);
        res.socket?.end();
      },
    ],
    // a reset once the bytes are out
    ['a reset', (res: ServerResponse, data: string) => res.write(data, () => res.socket?.destroy())],
  ])('throws a connection error when a real connection is cut mid-answer: %s', async (_name, cut) => {
    const api = await serving((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      cut(res, `data: ${JSON.stringify(chunk('Pa'))}\n\n`);
    });
    try {
      const keln = new Keln({ apiKey: KEY, apiUrl: api.url, maxRetries: 0 });
      // Node 24's fetch can fail the request itself when the close comes with the first bytes, so the connection
      // error may come from `create` or from the read.
      let thrown: unknown;
      try {
        const stream = await keln.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
        ({ thrown } = await readUntilThrown(stream));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(KelnConnectionError);
    } finally {
      await api.close();
    }
  });

  it("ends with the signal's reason when the caller aborts a stream it is reading", async () => {
    const reason = new Error('the caller pressed stop');
    const caller = new AbortController();
    const keln = new Keln({ apiKey: KEY, fetch: openStream(sse([chunk('Pa')], { done: false })) });
    const stream = await keln.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true }, { signal: caller.signal });
    const got: string[] = [];
    let thrown: unknown;
    try {
      for await (const c of stream) {
        got.push(c.choices[0]?.delta.content ?? '');
        caller.abort(reason);
      }
    } catch (e) {
      thrown = e;
    }
    expect(got).toEqual(['Pa']);
    expect(thrown).toBe(reason);
  });

  it("ends with the signal's reason on a real connection too", async () => {
    const api = await serving((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify(chunk('Pa'))}\n\n`); // and the rest is still coming
    });
    try {
      const reason = new Error('the caller pressed stop');
      const caller = new AbortController();
      const keln = new Keln({ apiKey: KEY, apiUrl: api.url });
      const stream = await keln.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true }, { signal: caller.signal });
      let thrown: unknown;
      try {
        for await (const _ of stream) caller.abort(reason);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBe(reason);
    } finally {
      await api.close();
    }
  });

  it('keeps the key out of a stream error that echoes it, in its message and its body', async () => {
    const echoed = { ...INTERRUPTED, error: { ...INTERRUPTED.error, message: `Rejected Bearer ${KEY}` } };
    const stream = await client([], [streamed(sse([chunk('Pa'), echoed]))]).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    const { thrown } = await readUntilThrown(stream);
    expect(thrown).toBeInstanceOf(KelnApiError);
    expect((thrown as KelnApiError).code).toBe('stream_interrupted');
    expect((thrown as KelnApiError).message).toBe('Rejected Bearer [redacted]');
    expect((thrown as KelnApiError).body).not.toContain(KEY);
    expect((thrown as KelnApiError).body).toContain('[redacted]');
    const unreadable = await client([], [streamed([`data: {not json ${KEY}\n\n`])]).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    const second = await readUntilThrown(unreadable);
    expect(second.thrown).toBeInstanceOf(KelnApiError);
    expect((second.thrown as KelnApiError).body).toBe('{not json [redacted]');
  });

  it('throws on a stream event that is not JSON', async () => {
    const stream = await client([], [streamed(['data: {not json\n\n'])]).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    await expect(collect(stream)).rejects.toThrow(/not JSON/);
  });

  it('retries opening a stream, and the retry streams', async () => {
    const seen: Seen[] = [];
    const stream = await client(seen, [error(503), streamed(sse([chunk('ok')]))]).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    const chunks = await collect<ChatCompletionChunk>(stream);
    expect(seen.map((r) => r.headers.get('x-keln-retry-count'))).toEqual(['0', '1']);
    expect(chunks[0]!.choices[0]!.delta.content).toBe('ok');
  });

  it('closes the connection when the reader stops early, and a second read throws KelnError', async () => {
    const stream = await client([], [streamed(sse([chunk('a'), chunk('b')]))]).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    for await (const c of stream) {
      expect(c.choices[0]!.delta.content).toBe('a');
      break;
    }
    expect(stream.controller.signal.aborted).toBe(true);
    const again = await failure(collect(stream));
    expect(again).toBeInstanceOf(KelnError);
    expect((again as Error).message).toBe('A stream can be read once, and this one has been read.');
  });

  it('replaces its own headers with the caller’s of the same name, whatever their case', async () => {
    const seen: Seen[] = [];
    const keln = client(seen, [ok(COMPLETION), streamed(sse([chunk('a')]))]);
    await keln.chat.completions.create(
      { model: 'm', messages: MESSAGES },
      { headers: { Authorization: 'Bearer another-key', 'Content-Type': 'application/json; charset=utf-8', 'X-Keln-Trace': 't1' } },
    );
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer another-key');
    expect(seen[0]!.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(seen[0]!.headers.get('x-keln-trace')).toBe('t1');
    const stream = await keln.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true }, { headers: { Accept: 'text/event-stream; q=1' } });
    await collect(stream);
    expect(seen[1]!.headers.get('accept')).toBe('text/event-stream; q=1');
    expect(seen[1]!.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });
});

describe('responses', () => {
  it('posts input and reads the response', async () => {
    const seen: Seen[] = [];
    const answer = { id: 'resp_1', object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Paris.' }] }] };
    const response = await client(seen, [ok(answer)]).responses.create({ model: 'test/chat', input: 'Capital?', instructions: 'Be brief.' });
    expect(seen[0]!.url).toBe(`${API}/v1/responses`);
    expect(seen[0]!.body).toEqual({ model: 'test/chat', input: 'Capital?', instructions: 'Be brief.' });
    expect(response.status).toBe('completed');
  });

  it('passes every streamed event through, failure events included', async () => {
    const events = sse(
      [
        ['response.created', { type: 'response.created', response: { id: 'resp_1' } }],
        ['response.output_text.delta', { type: 'response.output_text.delta', delta: 'Pa' }],
        ['error', { type: 'error', code: 'stream_interrupted', message: 'lost', param: null }],
        ['response.failed', { type: 'response.failed', response: { id: 'resp_1', status: 'failed' } }],
      ],
    );
    const stream = await client([], [streamed(events)]).responses.create({ model: 'm', input: [{ role: 'user', content: 'hi' }], stream: true });
    const got = await collect(stream);
    expect(got.map((e) => e.type)).toEqual(['response.created', 'response.output_text.delta', 'error', 'response.failed']);
  });

  it("ends with the signal's reason when the caller aborts a stream it is reading", async () => {
    const reason = new Error('the caller pressed stop');
    const caller = new AbortController();
    const events = sse([['response.created', { type: 'response.created', response: { id: 'resp_1' } }]], { done: false });
    const keln = new Keln({ apiKey: KEY, fetch: openStream(events) });
    const stream = await keln.responses.create({ model: 'm', input: 'hi', stream: true }, { signal: caller.signal });
    let thrown: unknown;
    try {
      for await (const _ of stream) caller.abort(reason);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(reason);
  });
});

describe('embeddings', () => {
  const b64 = (values: number[]): string => Buffer.from(new Float32Array(values).buffer).toString('base64');

  it('asks for base64 and hands back numbers', async () => {
    const seen: Seen[] = [];
    const answer = { object: 'list', model: 'm', usage: { prompt_tokens: 2, total_tokens: 2 }, data: [{ object: 'embedding', index: 0, embedding: b64([0.25, -1.5, 3]) }] };
    const result = await client(seen, [ok(answer)]).embeddings.create({ model: 'm', input: 'hello', dimensions: 3 });
    expect(seen[0]!.body).toEqual({ model: 'm', input: 'hello', dimensions: 3, encoding_format: 'base64' });
    expect(result.data[0]!.embedding).toEqual([0.25, -1.5, 3]);
  });

  it('returns an asked encoding as sent', async () => {
    const seen: Seen[] = [];
    const floats = { object: 'list', model: 'm', usage: {}, data: [{ index: 0, embedding: [0.5, 0.25] }] };
    const raw = { object: 'list', model: 'm', usage: {}, data: [{ index: 0, embedding: b64([0.5]) }] };
    const keln = client(seen, [ok(floats), ok(raw)]);
    const a = await keln.embeddings.create({ model: 'm', input: ['a', 'b'], encoding_format: 'float' });
    const b = await keln.embeddings.create({ model: 'm', input: 'a', encoding_format: 'base64' });
    expect(seen.map((r) => (r.body as { encoding_format: string }).encoding_format)).toEqual(['float', 'base64']);
    expect(a.data[0]!.embedding).toEqual([0.5, 0.25]);
    expect(b.data[0]!.embedding).toBe(raw.data[0]!.embedding);
  });
});

describe('rerank and decisions', () => {
  it('posts the rerank body and reads the results', async () => {
    const seen: Seen[] = [];
    const answer = { object: 'rerank', model: 'r', usage: { prompt_tokens: 260, total_tokens: 260 }, results: [{ index: 1, relevance_score: 0.96, document: { text: 'Paris.' } }] };
    const body = { model: 'r', query: 'capital?', documents: ['Berlin.', { text: 'Paris.' }], top_n: 1, return_documents: true, instruction: 'Find the city.' };
    const result = await client(seen, [ok(answer)]).rerank.create(body);
    expect(seen[0]!.url).toBe(`${API}/v1/rerank`);
    expect(seen[0]!.body).toEqual(body);
    expect(result.results[0]).toEqual({ index: 1, relevance_score: 0.96, document: { text: 'Paris.' } });
  });

  it('posts the System One body', async () => {
    const seen: Seen[] = [];
    const questions = { blue: { type: 'noul', instructions: 'Is the sky blue?' } };
    const result = await client(seen, [ok({ model: 'd', answers: { blue: { answer: 'yes' } } })]).decisions.create({ model: 'd', state: 'A clear day.', questions });
    expect(seen[0]!.url).toBe(`${API}/v1/decisions`);
    expect(seen[0]!.body).toEqual({ model: 'd', state: 'A clear day.', questions });
    expect(result.answers.blue).toEqual({ answer: 'yes' });
  });
});

describe('transcriptions', () => {
  const CLIP = new Uint8Array([...new TextEncoder().encode('RIFF$\0\0\0WAVEfmt '), ...new Array(28).fill(0)]);
  const TRANSCRIPTION = { text: 'Good afternoon.', usage: { type: 'duration', seconds: 4, cost: 0.000111 } };
  /** A form's text fields in order, files left out. */
  const fields = (form: FormData | undefined): Array<[string, string]> =>
    [...(form?.entries() ?? [])].filter((e): e is [string, string] => typeof e[1] === 'string');
  const files = (form: FormData | undefined): File[] =>
    [...(form?.entries() ?? [])].filter((e) => e[0] === 'file').map((e) => e[1] as File);

  it('uploads the file multipart and reads the answer', async () => {
    const seen: Seen[] = [];
    const file = await toFile(CLIP, 'clip.wav', { type: 'audio/wav' });
    const result = await client(seen, [ok(TRANSCRIPTION)]).audio.transcriptions.create({ model: 'test/transcribe', file });
    expect(seen[0]!.url).toBe(`${API}/v1/audio/transcriptions`);
    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.headers.get('content-type')).toBeNull(); // fetch sets it, with the form's boundary
    expect(seen[0]!.headers.get('x-keln-retry-count')).toBe('0');
    expect(fields(seen[0]!.form)).toEqual([['model', 'test/transcribe']]);
    const sent = files(seen[0]!.form);
    expect(sent.map((f) => [f.name, f.type])).toEqual([['clip.wav', 'audio/wav']]);
    expect(new Uint8Array(await sent[0]!.arrayBuffer())).toEqual(CLIP);
    expect(result.text).toBe('Good afternoon.');
    expect(result.usage?.seconds).toBe(4);
    expect(result._request_id).toBe('req-ok');
  });

  it('sends arrays as name[] fields, objects as name[key], and every other field', async () => {
    const seen: Seen[] = [];
    const result = await client(seen, [ok({ task: 'transcribe', text: 'a', language: 'english', duration: 4 })]).audio.transcriptions.create(
      {
        model: 'm',
        file: new Blob([CLIP]),
        response_format: 'verbose_json',
        timestamp_granularities: ['word', 'segment'],
        language: 'en',
        diarize: true,
        keyterms: ['Azure'],
        provider: { zdr: true },
        temperature: 0,
      },
      { headers: { 'x-keln-trace': 't1' }, query: { debug: '1' } },
    );
    expect(fields(seen[0]!.form)).toEqual([
      ['model', 'm'],
      ['response_format', 'verbose_json'],
      ['timestamp_granularities[]', 'word'],
      ['timestamp_granularities[]', 'segment'],
      ['language', 'en'],
      ['diarize', 'true'],
      ['keyterms[]', 'Azure'],
      ['provider[zdr]', 'true'],
      ['temperature', '0'],
    ]);
    expect(files(seen[0]!.form)[0]!.name).toBe('blob'); // FormData's name for an unnamed Blob
    expect(seen[0]!.headers.get('x-keln-trace')).toBe('t1');
    expect(seen[0]!.url).toBe(`${API}/v1/audio/transcriptions?debug=1`);
    expect(result.language).toBe('english');
  });

  it('hands back text, srt and vtt as a string', async () => {
    for (const format of ['text', 'srt', 'vtt'] as const) {
      const seen: Seen[] = [];
      const body = '1\n00:00:00,000 --> 00:00:01,000\nGood afternoon.\n';
      const answer = new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      const result = await client(seen, [answer]).audio.transcriptions.create({ model: 'm', file: new Blob([CLIP]), response_format: format });
      expect(result).toBe(body);
      expect(fields(seen[0]!.form)).toContainEqual(['response_format', format]);
    }
  });

  it('names a read stream by its path and buffers it, so a retry sends the same bytes', async () => {
    const { mkdtempSync, writeFileSync, createReadStream } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const path = join(mkdtempSync(join(tmpdir(), 'keln-')), 'meeting.wav');
    writeFileSync(path, CLIP);
    const seen: Seen[] = [];
    const result = await client(seen, [error(503), ok(TRANSCRIPTION)]).audio.transcriptions.create({ model: 'm', file: createReadStream(path) });
    expect(result.text).toBe('Good afternoon.');
    expect(seen.map((s) => s.headers.get('x-keln-retry-count'))).toEqual(['0', '1']);
    for (const s of seen) {
      const [file] = files(s.form);
      expect(file!.name).toBe('meeting.wav');
      expect(new Uint8Array(await file!.arrayBuffer())).toEqual(CLIP);
    }
  });

  it('throws a refusal as its class with its code', async () => {
    const keln = client([], [error(400, 'param_not_supported')]);
    const call = keln.audio.transcriptions.create({ model: 'm', file: new Blob([CLIP]), temperature: 0.4 });
    await expect(call).rejects.toBeInstanceOf(BadRequestError);
    await expect(client([], [error(400, 'param_not_supported')]).audio.transcriptions.create({ model: 'm', file: new Blob([CLIP]) })).rejects.toMatchObject({
      code: 'param_not_supported',
    });
  });

  it('makes a File from bytes, a response or a file with toFile', async () => {
    const fromBytes = await toFile(CLIP, 'a.wav');
    expect([fromBytes.name, fromBytes.size]).toEqual(['a.wav', CLIP.length]);
    const fromResponse = await toFile(new Response(CLIP, { headers: { 'content-type': 'audio/wav' } }), 'b.wav');
    expect([fromResponse.name, fromResponse.type]).toEqual(['b.wav', 'audio/wav']);
    expect(await toFile(fromBytes)).toBe(fromBytes);
    expect((await toFile(fromBytes, 'c.wav')).name).toBe('c.wav');
  });

  it("ends with the signal's reason at once while it still reads the file, and stops reading it", async () => {
    let requests = 0;
    let returned = false;
    // A file still arriving: its first bytes, then nothing yet.
    const arriving: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => {
        let first = true;
        return {
          next: async (): Promise<IteratorResult<Uint8Array>> => {
            if (!first) return await new Promise<never>(() => {});
            first = false;
            return { done: false, value: CLIP };
          },
          return: async (): Promise<IteratorResult<Uint8Array>> => {
            returned = true;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const keln = new Keln({
      apiKey: KEY,
      fetch: async () => {
        requests += 1;
        return ok(TRANSCRIPTION);
      },
    });
    const reason = new Error('the caller gave up');
    const caller = new AbortController();
    const call = keln.audio.transcriptions.create({ model: 'm', file: arriving }, { signal: caller.signal });
    setTimeout(() => caller.abort(reason), 20);
    expect(await failure(within(2000, call))).toBe(reason);
    expect(requests).toBe(0);
    await eventually(() => returned);
  });

  it('throws KelnTimeoutError when reading the file outlasts the timeout', async () => {
    async function* arriving(): AsyncGenerator<Uint8Array> {
      yield CLIP;
      await new Promise(() => {});
    }
    const keln = new Keln({ apiKey: KEY, fetch: async () => ok(TRANSCRIPTION) });
    const thrown = await failure(within(2000, keln.audio.transcriptions.create({ model: 'm', file: arriving() }, { timeout: 50 })));
    expect(thrown).toBeInstanceOf(KelnTimeoutError);
  });

  it('counts the time spent reading the file against the timeout', async () => {
    async function* slow(): AsyncGenerator<Uint8Array> {
      await new Promise((resolve) => setTimeout(resolve, 120));
      yield CLIP;
    }
    // 120 ms reading and 120 ms answering: past a 200 ms timeout in all, though each part fits it.
    const keln = new Keln({
      apiKey: KEY,
      fetch: async (_input, init) =>
        await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(ok(TRANSCRIPTION)), 120);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          });
        }),
    });
    const thrown = await failure(within(2000, keln.audio.transcriptions.create({ model: 'm', file: slow() }, { timeout: 200 })));
    expect(thrown).toBeInstanceOf(KelnTimeoutError);
  });
});

describe('speech', () => {
  const MP3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00, ...new Array(400).fill(0)]);
  const USAGE = {
    'x-keln-usage-prompt-tokens': '8',
    'x-keln-usage-completion-tokens': '50',
    'x-keln-usage-cost': '0.001135',
    'x-keln-audio-seconds': '2.000',
  };
  const spoken = (content: Uint8Array = MP3, headers: Record<string, string> = {}): Response =>
    new Response(content, { headers: { 'content-type': 'audio/mpeg', 'x-keln-request-id': 'req-sp', ...USAGE, ...headers } });

  it('posts the body and returns the audio with its usage', async () => {
    const seen: Seen[] = [];
    const audio = await client(seen, [spoken()]).audio.speech.create({
      model: 'google/gemini-3.8-flash-tts',
      input: 'Good afternoon.',
      voice: 'Kore',
      instructions: 'Warmly',
    });
    expect(seen[0]!.url).toBe(`${API}/v1/audio/speech`);
    expect(seen[0]!.headers.get('content-type')).toBe('application/json');
    expect(seen[0]!.body).toEqual({ model: 'google/gemini-3.8-flash-tts', input: 'Good afternoon.', voice: 'Kore', instructions: 'Warmly' });
    expect(audio.content).toEqual(MP3);
    expect(new Uint8Array(await audio.arrayBuffer())).toEqual(MP3);
    expect(audio.contentType).toBe('audio/mpeg');
    expect(audio.usage).toEqual({ prompt_tokens: 8, completion_tokens: 50, cost: 0.001135, seconds: 2 });
    expect(audio._request_id).toBe('req-sp');
  });

  it('sends turns and every other field unchanged', async () => {
    const seen: Seen[] = [];
    const input = [{ text: 'Hi.', voice: 'Kore' }, { text: 'Hello.', voice: 'Puck', instructions: 'Cheerfully' }];
    const wav = new TextEncoder().encode('RIFF....');
    const audio = await client(seen, [spoken(wav, { 'content-type': 'audio/wav' })]).audio.speech.create(
      { model: 'm', input, response_format: 'wav', provider: { zdr: true } },
      { headers: { 'x-keln-trace': 't1' }, query: { debug: '1' } },
    );
    expect(seen[0]!.body).toEqual({ model: 'm', input, response_format: 'wav', provider: { zdr: true } });
    expect(seen[0]!.url).toBe(`${API}/v1/audio/speech?debug=1`);
    expect(seen[0]!.headers.get('x-keln-trace')).toBe('t1');
    expect(audio.contentType).toBe('audio/wav');
  });

  it('reads no usage when the headers are missing, and retries a busy API', async () => {
    const seen: Seen[] = [];
    const bare = new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } });
    const audio = await client(seen, [error(503), bare]).audio.speech.create({ model: 'm', input: 'Hi.' });
    expect(seen.map((r) => r.headers.get('x-keln-retry-count'))).toEqual(['0', '1']);
    expect(audio.usage).toEqual({});
    expect(audio._request_id).toBeUndefined();
  });

  it('throws a refusal as its class with its code', async () => {
    const call = client([], [error(400, 'voice_not_supported')]).audio.speech.create({ model: 'm', input: 'Hi.', voice: 'alloy' });
    await expect(call).rejects.toBeInstanceOf(BadRequestError);
    await expect(client([], [error(400, 'voice_not_supported')]).audio.speech.create({ model: 'm', input: 'Hi.' })).rejects.toMatchObject({
      code: 'voice_not_supported',
    });
  });
});

describe('images', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]);
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, ...new Array(16).fill(0)]);
  const PICTURE = Buffer.from(PNG).toString('base64');
  // The counts for a 1K picture with the model's default thinking, as the API bills them.
  const USAGE = {
    input_tokens: 15,
    output_tokens: 1904,
    total_tokens: 1919,
    input_tokens_details: { text_tokens: 15, image_tokens: 0 },
    output_tokens_details: { image_tokens: 1120, text_tokens: 784 },
    cost: 0.045427875,
  };
  // The API's answer: the picture as base64 in `data[0].b64_json`, with its `media_type`, and `usage.cost`.
  const IMAGE = { created: 1794294328, data: [{ b64_json: PICTURE, media_type: 'image/png' }], background: 'opaque', output_format: 'png', size: '1024x1024', usage: USAGE };
  // A request the model's filter refused, as the API answers it.
  const BLOCKED = {
    error: {
      message: "The image was blocked by the model's safety filter. Change the prompt and try again.",
      type: 'image_generation_user_error',
      code: 'moderation_blocked',
      moderation_details: { moderation_stage: 'output' },
    },
  };
  /** The API's streamed answer: one completed event with the picture, then the end marker, nothing before it. */
  const drawn = (event: string): Response => {
    const data = { type: event, b64_json: PICTURE, media_type: 'image/png', created_at: 1794294328, size: '1024x1024', quality: 'auto', background: 'opaque', output_format: 'png', usage: USAGE };
    return streamed([`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, 'data: [DONE]\n\n']);
  };
  /** A form's text fields in order. */
  const fields = (form: FormData | undefined): Array<[string, string]> =>
    [...(form?.entries() ?? [])].filter((e): e is [string, string] => typeof e[1] === 'string');
  /** A form's files in order: field, filename, type and bytes. */
  const files = async (form: FormData | undefined): Promise<Array<[string, string, string, Uint8Array]>> => {
    const out: Array<[string, string, string, Uint8Array]> = [];
    for (const [name, value] of form?.entries() ?? []) {
      if (typeof value !== 'string') out.push([name, value.name, value.type, new Uint8Array(await value.arrayBuffer())]);
    }
    return out;
  };

  it('posts the JSON body and reads the picture, its size and its usage', async () => {
    const seen: Seen[] = [];
    const result = await client(seen, [ok(IMAGE)]).images.generate({ model: 'google/gemini-nano-banana-2.1', prompt: 'A lighthouse at dawn.' });
    expect([seen[0]!.method, seen[0]!.url]).toEqual(['POST', `${API}/v1/images/generations`]);
    expect(seen[0]!.headers.get('content-type')).toBe('application/json');
    expect(seen[0]!.headers.get('x-keln-retry-count')).toBe('0');
    expect(seen[0]!.body).toEqual({ model: 'google/gemini-nano-banana-2.1', prompt: 'A lighthouse at dawn.' });
    expect(new Uint8Array(Buffer.from(result.data[0]!.b64_json, 'base64'))).toEqual(PNG);
    expect([result.data[0]!.media_type, result.size, result.output_format]).toEqual(['image/png', '1024x1024', 'png']);
    expect(result.usage?.output_tokens_details?.image_tokens).toBe(1120);
    expect(result.usage?.cost).toBe(0.045427875);
    expect(result._request_id).toBe('req-ok');
    expect(JSON.parse(JSON.stringify(result))).toEqual(IMAGE);
  });

  it("sends the image fields, Keln's size fields and every other field unchanged", async () => {
    const seen: Seen[] = [];
    const body = {
      model: 'm',
      prompt: 'A lighthouse at dawn.',
      aspect_ratio: '16:9',
      resolution: '2K',
      size: 'auto',
      output_format: 'jpeg' as const,
      n: 1,
      quality: 'auto' as const,
      background: 'opaque' as const,
      moderation: 'auto' as const,
      response_format: 'b64_json' as const,
      user: 'u-1',
      safety_identifier: 's-1',
      input_references: [{ type: 'image_url', image_url: { url: 'https://example.com/room.png' } }],
      provider: { zdr: true },
    };
    await client(seen, [ok(IMAGE)]).images.generate(body, { headers: { 'x-keln-trace': 't1' }, query: { debug: '1' } });
    expect(seen[0]!.body).toEqual(body);
    expect(seen[0]!.headers.get('x-keln-trace')).toBe('t1');
    expect(seen[0]!.url).toBe(`${API}/v1/images/generations?debug=1`);
  });

  it('streams a picture as its one completed event', async () => {
    const seen: Seen[] = [];
    const stream = await client(seen, [drawn('image_generation.completed')]).images.generate({ model: 'm', prompt: 'p', stream: true });
    expect(stream).toBeInstanceOf(Stream);
    const events = await collect<ImageStreamEvent>(stream);
    expect(seen[0]!.url).toBe(`${API}/v1/images/generations`);
    expect(seen[0]!.body).toEqual({ model: 'm', prompt: 'p', stream: true });
    expect(seen[0]!.headers.get('accept')).toBe('text/event-stream');
    expect(events.map((e) => e.type)).toEqual(['image_generation.completed']); // the stream stops at [DONE]
    expect(new Uint8Array(Buffer.from(events[0]!.b64_json, 'base64'))).toEqual(PNG);
    expect([events[0]!.size, events[0]!.usage?.cost, stream.requestId]).toEqual(['1024x1024', 0.045427875, 'req-stream']);
  });

  it("ends a picture's stream with the signal's reason when the caller aborts it", async () => {
    const reason = new Error('the caller pressed stop');
    const caller = new AbortController();
    const keln = new Keln({ apiKey: KEY, fetch: openStream([': keepalive\n\n']) });
    const stream = await keln.images.generate({ model: 'm', prompt: 'p', stream: true }, { signal: caller.signal });
    setTimeout(() => caller.abort(reason), 20);
    expect((await readUntilThrown(stream)).thrown).toBe(reason);
  });

  it("ends an edit with the signal's reason, or KelnTimeoutError, while it still reads a file, in either form", async () => {
    const arriving = (): AsyncIterable<Uint8Array> => ({
      [Symbol.asyncIterator]: () => ({ next: async (): Promise<IteratorResult<Uint8Array>> => await new Promise<never>(() => {}) }),
    });
    let requests = 0;
    const keln = new Keln({
      apiKey: KEY,
      fetch: async () => {
        requests += 1;
        return ok(IMAGE);
      },
    });
    const reason = new Error('the caller gave up');
    const caller = new AbortController();
    setTimeout(() => caller.abort(reason), 20);
    const multipart = keln.images.edit({ model: 'm', prompt: 'p', image: arriving() }, { signal: caller.signal });
    expect(await failure(within(2000, multipart))).toBe(reason);
    const json = keln.images.edit({ model: 'm', prompt: 'p', image: [arriving(), 'https://example.com/room.png'] }, { timeout: 50 });
    expect(await failure(within(2000, json))).toBeInstanceOf(KelnTimeoutError);
    expect(requests).toBe(0);
  });

  it('uploads one file multipart', async () => {
    const seen: Seen[] = [];
    const image = await toFile(PNG, 'room.png', { type: 'image/png' });
    const result = await client(seen, [ok(IMAGE)]).images.edit({ model: 'm', image, prompt: 'Make the walls blue.' });
    expect([seen[0]!.method, seen[0]!.url]).toEqual(['POST', `${API}/v1/images/edits`]);
    expect(seen[0]!.headers.get('content-type')).toBeNull(); // fetch sets it, with the form's boundary
    // `images.edit({ model, image, prompt })` sends the body's fields in order, the file under `image`.
    expect([...seen[0]!.form!.keys()]).toEqual(['model', 'image', 'prompt']);
    expect(fields(seen[0]!.form)).toEqual([
      ['model', 'm'],
      ['prompt', 'Make the walls blue.'],
    ]);
    expect(await files(seen[0]!.form)).toEqual([['image', 'room.png', 'image/png', PNG]]);
    expect(result.data[0]!.b64_json).toBe(PICTURE);
    expect(result._request_id).toBe('req-ok');
  });

  it('sends several files each as image[], a list of one as a list, a stream named by its path', async () => {
    const { mkdtempSync, writeFileSync, createReadStream } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const path = join(mkdtempSync(join(tmpdir(), 'keln-')), 'room.png');
    writeFileSync(path, PNG);
    const seen: Seen[] = [];
    const keln = client(seen, [ok(IMAGE), ok(IMAGE)]);
    await keln.images.edit({
      model: 'm',
      image: [createReadStream(path), await toFile(JPEG, 'lamp.jpg', { type: 'image/jpeg' })],
      prompt: 'Put the lamp from the second picture on the desk in the first.',
      n: 1,
      size: 'auto',
      resolution: '1K',
      partial_images: 0,
      session_id: 's-1',
    });
    await keln.images.edit({ model: 'm', image: [new Blob([PNG]), new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } })], prompt: 'Make it blue.' });
    expect(await files(seen[0]!.form)).toEqual([
      ['image[]', 'room.png', '', PNG],
      ['image[]', 'lamp.jpg', 'image/jpeg', JPEG],
    ]);
    expect(fields(seen[0]!.form)).toEqual([
      ['model', 'm'],
      ['prompt', 'Put the lamp from the second picture on the desk in the first.'],
      ['n', '1'],
      ['size', 'auto'],
      ['resolution', '1K'],
      ['partial_images', '0'],
      ['session_id', 's-1'],
    ]); // numbers go as text, as every form field does
    // FormData's name for an unnamed Blob, and makeFile's for a fetch Response with no URL
    expect((await files(seen[1]!.form)).map((f) => f.slice(0, 3))).toEqual([
      ['image[]', 'blob', ''],
      ['image[]', 'unknown_file', 'image/jpeg'],
    ]);
  });

  it("sends a mask as a file, and throws the API's refusal with its code", async () => {
    const seen: Seen[] = [];
    const call = client(seen, [error(400, 'param_not_supported')]).images.edit({
      model: 'm',
      image: await toFile(PNG, 'room.png'),
      mask: await toFile(PNG, 'mask.png'),
      prompt: 'p',
    });
    await expect(call).rejects.toMatchObject({ status: 400, code: 'param_not_supported' });
    expect((await files(seen[0]!.form)).map((f) => f.slice(0, 2))).toEqual([
      ['image', 'room.png'],
      ['mask', 'mask.png'],
    ]);
    expect(seen).toHaveLength(1);
  });

  it('sends an edit from a link as the JSON form', async () => {
    const seen: Seen[] = [];
    const result = await client(seen, [ok(IMAGE)]).images.edit({ model: 'm', image: 'https://example.com/room.png', prompt: 'p', aspect_ratio: '16:9' });
    expect(seen[0]!.headers.get('content-type')).toBe('application/json');
    expect(seen[0]!.body).toEqual({ images: ['https://example.com/room.png'], model: 'm', prompt: 'p', aspect_ratio: '16:9' });
    expect(result.size).toBe('1024x1024');
  });

  it('sends files beside a link as data URLs, typed as their parts would be', async () => {
    const seen: Seen[] = [];
    const linked = { image_url: `data:image/png;base64,${PICTURE}` };
    await client(seen, [ok(IMAGE)]).images.edit({
      model: 'm',
      image: ['https://example.com/room.png', await toFile(JPEG, 'lamp.jpg', { type: 'image/jpeg' }), new Blob([PNG]), linked],
      mask: await toFile(PNG, 'mask.png', { type: 'image/png' }),
      prompt: 'Put the lamp in the room.',
    });
    const sent = seen[0]!.body as { images: unknown[]; mask: unknown };
    expect(sent.images).toEqual([
      'https://example.com/room.png',
      `data:image/jpeg;base64,${Buffer.from(JPEG).toString('base64')}`,
      `data:application/octet-stream;base64,${PICTURE}`,
      linked,
    ]); // the API reads each picture's type from its bytes
    expect(sent.mask).toBe(`data:image/png;base64,${PICTURE}`); // the API names its refusal of a mask
  });

  it('streams an edit: stream in the form, its one image_edit.completed event', async () => {
    const seen: Seen[] = [];
    const stream = await client(seen, [drawn('image_edit.completed')]).images.edit({
      model: 'm',
      image: [new Blob([PNG]), new Blob([JPEG])],
      prompt: 'p',
      stream: true,
    });
    const events = await collect<ImageStreamEvent>(stream);
    expect(seen[0]!.url).toBe(`${API}/v1/images/edits`);
    expect(fields(seen[0]!.form)).toEqual([
      ['model', 'm'],
      ['prompt', 'p'],
      ['stream', 'true'],
    ]);
    expect((await files(seen[0]!.form)).map((f) => f[0])).toEqual(['image[]', 'image[]']);
    expect(seen[0]!.headers.get('accept')).toBe('text/event-stream');
    expect(events.map((e) => e.type)).toEqual(['image_edit.completed']);
  });

  it('streams an edit from a link too', async () => {
    const seen: Seen[] = [];
    const stream = await client(seen, [drawn('image_edit.completed')]).images.edit({ model: 'm', image: 'https://example.com/room.png', prompt: 'p', stream: true });
    expect(seen[0]!.body).toEqual({ images: ['https://example.com/room.png'], model: 'm', prompt: 'p', stream: true });
    expect((await collect<ImageStreamEvent>(stream)).map((e) => e.type)).toEqual(['image_edit.completed']);
  });

  it.each(['generate', 'edit'] as const)('throws a blocked %s as BadRequestError with its stage, and never sends it again', async (route) => {
    const seen: Seen[] = [];
    const blocked = new Response(JSON.stringify(BLOCKED), {
      status: 400,
      headers: { 'content-type': 'application/json', 'x-keln-request-id': 'req-blocked' },
    });
    const keln = client(seen, [blocked]);
    const call =
      route === 'generate' ? keln.images.generate({ model: 'm', prompt: 'p' }) : keln.images.edit({ model: 'm', image: new Blob([PNG]), prompt: 'p' });
    const e = (await call.catch((x: unknown) => x)) as KelnApiError;
    expect(e).toBeInstanceOf(BadRequestError);
    expect(seen).toHaveLength(1); // a block is the prompt's to change
    expect([e.status, e.code, e.type, e.requestId]).toEqual([400, 'moderation_blocked', 'image_generation_user_error', 'req-blocked']);
    expect(JSON.parse(e.body).error.moderation_details.moderation_stage).toBe('output');
  });

  it('waits as a busy server asks and sends the same files again', async () => {
    const seen: Seen[] = [];
    const busy = error(503, undefined, { 'retry-after': '2' });
    const result = await client(seen, [busy, ok(IMAGE)]).images.edit({
      model: 'm',
      image: [await toFile(PNG, 'room.png'), await toFile(JPEG, 'lamp.jpg')],
      prompt: 'p',
    });
    expect(result.data[0]!.b64_json).toBe(PICTURE);
    expect(seen.map((r) => r.headers.get('x-keln-retry-count'))).toEqual(['0', '1']);
    for (const s of seen) expect((await files(s.form)).map((f) => f[3])).toEqual([PNG, JPEG]);
  });
});

describe('retries and errors', () => {
  const create = (keln: Keln) => keln.chat.completions.create({ model: 'm', messages: MESSAGES });

  it('tries a busy API again, counting the tries', async () => {
    const seen: Seen[] = [];
    expect((await create(client(seen, [error(503), error(502), ok(COMPLETION)]))).id).toBe('chatcmpl-1');
    expect(seen.map((r) => r.headers.get('x-keln-retry-count'))).toEqual(['0', '1', '2']);
  });

  it.each([408, 409, 429, 500, 502, 503, 504])('tries a %i again', async (status) => {
    const seen: Seen[] = [];
    await create(client(seen, [error(status), ok(COMPLETION)]));
    expect(seen).toHaveLength(2);
  });

  it.each([
    [400, BadRequestError],
    [401, AuthenticationError],
    [402, KelnApiError],
    [403, PermissionDeniedError],
    [404, NotFoundError],
    [422, UnprocessableEntityError],
  ])('throws a %i at once as its class', async (status, Class) => {
    const seen: Seen[] = [];
    const e = await create(client(seen, [error(status, 'model_not_found')])).catch((x: unknown) => x);
    expect(seen).toHaveLength(1);
    expect(e).toBeInstanceOf(Class);
    expect((e as Error).constructor).toBe(Class);
    expect([(e as KelnApiError).status, (e as KelnApiError).code, (e as KelnApiError).requestId]).toEqual([status, 'model_not_found', `req-${status}`]);
  });

  it('throws the last failure after max retries', async () => {
    const seen: Seen[] = [];
    const e = await create(client(seen, [error(500), error(500), error(500, 'upstream_incomplete')])).catch((x: unknown) => x);
    expect(seen).toHaveLength(3); // the first try and the default 2 retries
    expect(e).toBeInstanceOf(InternalServerError);
    expect((e as KelnApiError).code).toBe('upstream_incomplete');
  });

  it('throws a rate limit that outlasts the retries as RateLimitError', async () => {
    const seen: Seen[] = [];
    const e = await create(client(seen, [error(429), error(429), error(429)])).catch((x: unknown) => x);
    expect(seen).toHaveLength(3);
    expect(e).toBeInstanceOf(RateLimitError);
    expect((e as Error).constructor).toBe(RateLimitError);
  });

  it('sends once with maxRetries 0', async () => {
    const seen: Seen[] = [];
    await expect(create(client(seen, [error(409)], { maxRetries: 0 }))).rejects.toBeInstanceOf(ConflictError);
    expect(seen).toHaveLength(1);
  });

  it('honours retry-after and retry-after-ms', async () => {
    const seen: Seen[] = [];
    await create(client(seen, [error(429, undefined, { 'retry-after': '0.1' }), error(503, undefined, { 'retry-after-ms': '10' }), ok(COMPLETION)]));
    expect(seen).toHaveLength(3);
  });

  it('obeys x-should-retry both ways', async () => {
    const seen: Seen[] = [];
    const keln = client(seen, [error(503, undefined, { 'x-should-retry': 'false' }), error(400, undefined, { 'x-should-retry': 'true' }), ok(COMPLETION)]);
    await expect(create(keln)).rejects.toBeInstanceOf(InternalServerError);
    await create(keln);
    expect(seen).toHaveLength(3);
  });

  it('tries a transport failure again', async () => {
    const seen: Seen[] = [];
    const reset = new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
    expect((await create(client(seen, [reset, reset, ok(COMPLETION)]))).id).toBe('chatcmpl-1');
    expect(seen).toHaveLength(3);
  });

  it('throws a transport failure that outlasts the retries, without the key', async () => {
    const reset = new TypeError('fetch failed', { cause: new Error(`refused, key ${KEY}`) });
    const e = await client([], [reset, reset, reset]).embeddings.create({ model: 'm', input: 'x' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(KelnConnectionError);
    expect(String((e as Error).message)).not.toContain(KEY);
  });

  it('asks again for an answer cut halfway', async () => {
    const seen: Seen[] = [];
    const encoder = new TextEncoder();
    const cut = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"id": "chat'));
          controller.error(new TypeError('terminated'));
        },
      }),
    );
    expect((await create(client(seen, [cut, ok(COMPLETION)]))).id).toBe('chatcmpl-1');
    expect(seen).toHaveLength(2);
  });

  it('throws at once when the timeout cannot cover the wait', async () => {
    const seen: Seen[] = [];
    const keln = client(seen, [error(503, undefined, { 'retry-after': '30' })]);
    await expect(keln.chat.completions.create({ model: 'm', messages: MESSAGES }, { timeout: 5_000 })).rejects.toBeInstanceOf(InternalServerError);
    expect(seen).toHaveLength(1);
  });

  it('throws KelnTimeoutError when the call runs past its timeout', async () => {
    const hang = (): Response => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const keln = new Keln({
      apiKey: KEY,
      fetch: async (_input, init) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (init?.signal?.aborted) return hang();
        return ok(COMPLETION);
      },
    });
    await expect(keln.chat.completions.create({ model: 'm', messages: MESSAGES }, { timeout: 1 })).rejects.toBeInstanceOf(KelnTimeoutError);
  });

  it("throws the signal's reason when the caller aborts", async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    controller.abort(reason);
    const keln = new Keln({
      apiKey: KEY,
      fetch: async (_input, init) => {
        if (init?.signal?.aborted) throw init.signal.reason;
        return ok(COMPLETION);
      },
    });
    await expect(keln.chat.completions.create({ model: 'm', messages: MESSAGES }, { signal: controller.signal })).rejects.toBe(reason);
  });

  it('throws on an answer that is not a JSON object', async () => {
    await expect(client([], [new Response('[1, 2]')]).rerank.create({ model: 'm', query: 'q', documents: ['a'] })).rejects.toThrow(/not a JSON object/);
  });

  it('refuses a maxRetries that is not a count', () => {
    expect(() => new Keln({ apiKey: KEY, maxRetries: -1 })).toThrow(KelnError);
  });
});

// The retry rules themselves (retry.ts): a server delay from 0 to 60 s is taken as given, anything else falls back to
// 0.5 s doubling to 8 s.
describe('the retry rules', () => {
  const h = (headers: Record<string, string>): Headers => new Headers(headers);

  it.each([
    [{ 'retry-after': '20' }, 20_000],
    [{ 'retry-after': '0' }, 0],
    [{ 'retry-after': '60' }, 60_000],
    [{ 'retry-after-ms': '250' }, 250],
    [{ 'retry-after-ms': '250', 'retry-after': '9' }, 250],
  ])('takes %o as %i ms', (headers, ms) => {
    expect(retryDelayMs(0, h(headers))).toBe(ms);
  });

  it.each([[{ 'retry-after': '61' }], [{ 'retry-after': '-10' }], [{ 'retry-after': 'nonsense' }], [{}]])('falls back from %o', (headers) => {
    const ms = retryDelayMs(0, h(headers));
    expect(ms).toBeGreaterThanOrEqual(375);
    expect(ms).toBeLessThanOrEqual(500);
  });

  it('reads a date', () => {
    const at = new Date(Date.now() + 10_000).toUTCString();
    const ms = retryDelayMs(0, h({ 'retry-after': at }));
    expect(ms).toBeGreaterThan(8_000);
    expect(ms).toBeLessThanOrEqual(10_000);
  });

  it('never waits the same twice: up to 25% off at random', () => {
    const waits = Array.from({ length: 200 }, () => retryDelayMs(0, undefined));
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(375);
    expect(Math.max(...waits)).toBeLessThanOrEqual(500);
    expect(new Set(waits).size).toBeGreaterThan(1);
  });

  it('doubles to 8 s with up to 25% off', () => {
    expect(retryDelayMs(1, undefined)).toBeGreaterThanOrEqual(750);
    expect(retryDelayMs(1, undefined)).toBeLessThanOrEqual(1000);
    expect(retryDelayMs(10, undefined)).toBeGreaterThanOrEqual(6000);
    expect(retryDelayMs(10, undefined)).toBeLessThanOrEqual(8000);
  });

  it.each([
    [400, false],
    [401, false],
    [402, false],
    [404, false],
    [408, true],
    [409, true],
    [413, false],
    [422, false],
    [429, true],
    [500, true],
    [503, true],
    [529, true],
  ])('a %i is retried: %s', (status, retried) => {
    expect(shouldRetry(status, new Headers())).toBe(retried);
  });

  it('obeys x-should-retry', () => {
    expect(shouldRetry(400, h({ 'x-should-retry': 'true' }))).toBe(true);
    expect(shouldRetry(503, h({ 'x-should-retry': 'false' }))).toBe(false);
  });

  it('names the SDK and where it runs', () => {
    expect(Object.keys(platformHeaders()).sort()).toEqual(
      ['x-keln-arch', 'x-keln-lang', 'x-keln-os', 'x-keln-package-version', 'x-keln-runtime', 'x-keln-runtime-version'].sort(),
    );
    expect(platformHeaders()['x-keln-lang']).toBe('js');
  });
});

describe('the model list', () => {
  const MODELS = {
    object: 'list',
    data: [
      {
        id: 'a/chat',
        object: 'model',
        owned_by: 'keln',
        created: 1783468800,
        context_length: 131072,
        input_modalities: ['text'],
        output_modalities: ['text'],
        pricing: { prompt: '0.0000003', completion: '0.0000012' },
      },
      {
        id: 'b/tts',
        object: 'model',
        owned_by: 'keln',
        created: 1783468800,
        input_modalities: ['text'],
        output_modalities: ['speech'],
        pricing: { prompt: '0.0000005', completion: '0.00001' },
        supported_voices: ['Kore', 'Puck'],
      },
    ],
  };

  it('gets GET /v1/models with the key and no body, and reads the list', async () => {
    const seen: Seen[] = [];
    const list = await client(seen, [ok(MODELS)]).models.list();
    const request = seen[0]!;
    expect([request.method, request.url]).toEqual(['GET', `${API}/v1/models`]);
    expect(request.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(request.headers.get('content-type')).toBeNull();
    expect([request.body, request.form]).toEqual([undefined, undefined]);
    expect(list.data.map((m) => m.id)).toEqual(['a/chat', 'b/tts']);
    expect(list.data[1]!.supported_voices).toEqual(['Kore', 'Puck']);
    expect(list._request_id).toBe('req-ok');
    expect(JSON.parse(JSON.stringify(list))).toEqual(MODELS);
  });

  it('loops over each model with for await', async () => {
    const ids: string[] = [];
    for await (const model of client([], [ok(MODELS)]).models.list()) ids.push(model.id);
    expect(ids).toEqual(['a/chat', 'b/tts']);
  });

  it('tries a busy API again with the same GET, and sends the call options', async () => {
    const seen: Seen[] = [];
    await client(seen, [error(503), ok(MODELS)]).models.list({ headers: { 'x-keln-trace': 't1' }, query: { a: '1' } });
    expect(seen.map((r) => [r.method, r.url, r.headers.get('x-keln-retry-count'), r.headers.get('x-keln-trace')])).toEqual([
      ['GET', `${API}/v1/models?a=1`, '0', 't1'],
      ['GET', `${API}/v1/models?a=1`, '1', 't1'],
    ]);
  });

  it('throws a refusal whichever way it is read', async () => {
    await expect(client([], [error(401)]).models.list()).rejects.toBeInstanceOf(AuthenticationError);
    const loop = async (): Promise<void> => {
      for await (const model of client([], [error(401)]).models.list()) expect(model).toBeUndefined();
    };
    await expect(loop()).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe('withResponse', () => {
  const SERVED = {
    'x-keln-mode': 'standard',
    'x-keln-lite-fallback': 'no_lite_pair',
    'x-keln-inert-params': 'provider,transforms',
    'x-ratelimit-limit-requests': '100',
    'x-ratelimit-remaining-requests': '199',
    'x-ratelimit-reset-requests': '1',
  };
  const read = (headers: Headers): Record<string, string | null> => Object.fromEntries(Object.keys(SERVED).map((h) => [h, headers.get(h)]));

  it('gives the answer with the response it came in; awaited alone, the same answer', async () => {
    const seen: Seen[] = [];
    const keln = client(seen, [ok(COMPLETION, SERVED), ok(COMPLETION, SERVED)]);
    const { data, response, request_id } = await keln.chat.completions.create({ model: 'm', messages: MESSAGES, service_tier: 'lite' }).withResponse();
    expect(data.choices[0]!.message.content).toBe('Paris.');
    expect([data._request_id, request_id, response.status]).toEqual(['req-ok', 'req-ok', 200]);
    expect(read(response.headers)).toEqual(SERVED);
    const plain = await keln.chat.completions.create({ model: 'm', messages: MESSAGES });
    expect(plain).toEqual(data);
    expect(seen).toHaveLength(2);
  });

  it('sends one request however often the call is read', async () => {
    const seen: Seen[] = [];
    const call = client(seen, [ok(COMPLETION, SERVED)]).chat.completions.create({ model: 'm', messages: MESSAGES });
    const first = await call;
    const { data } = await call.withResponse();
    expect(await call.then((c) => c.id)).toBe('chatcmpl-1');
    expect(data).toBe(first);
    expect(seen).toHaveLength(1);
  });

  it('is a Promise: instanceof, Promise.all, then, catch and finally', async () => {
    const keln = client([], [ok(COMPLETION), ok(COMPLETION), error(404)]);
    const call = keln.chat.completions.create({ model: 'm', messages: MESSAGES });
    expect(call).toBeInstanceOf(Promise);
    expect(call).toBeInstanceOf(ApiPromise);
    const [a, b] = await Promise.all([call, keln.chat.completions.create({ model: 'm', messages: MESSAGES })]);
    expect([a.id, b.id]).toEqual(['chatcmpl-1', 'chatcmpl-1']);
    let finished = false;
    const failed = keln.rerank.create({ model: 'm', query: 'q', documents: ['d'] }).finally(() => {
      finished = true;
    });
    await expect(failed).rejects.toBeInstanceOf(NotFoundError);
    expect(finished).toBe(true);
  });

  const lite = { 'x-keln-mode': 'lite' };
  const picture = { created: 1, data: [{ b64_json: 'iVBORw==' }] };
  const calls: Array<[string, () => Response, (keln: Keln) => ApiPromise<unknown>]> = [
    ['responses', () => ok({ id: 'resp_1', object: 'response', status: 'completed', output: [] }, lite), (k) => k.responses.create({ model: 'm', input: 'hi' })],
    [
      'embeddings',
      () => ok({ object: 'list', model: 'm', data: [{ object: 'embedding', index: 0, embedding: 'AACAPwAAAEA=' }], usage: { prompt_tokens: 1, total_tokens: 1 } }, lite),
      (k) => k.embeddings.create({ model: 'm', input: 'x' }),
    ],
    [
      'rerank',
      () => ok({ object: 'rerank', model: 'm', results: [], usage: { prompt_tokens: 1, total_tokens: 1 } }, lite),
      (k) => k.rerank.create({ model: 'm', query: 'q', documents: ['d'] }),
    ],
    ['decisions', () => ok({ model: 'm', answers: {} }, lite), (k) => k.decisions.create({ model: 'm', state: 's', questions: {} })],
    [
      'a text transcription',
      () => new Response('Hello.', { headers: lite }),
      (k) => k.audio.transcriptions.create({ model: 'm', file: new Blob([new Uint8Array(4)]), response_format: 'text' }),
    ],
    [
      'speech',
      () => new Response(new Uint8Array([0xff, 0xfb]), { headers: { 'content-type': 'audio/mpeg', ...lite } }),
      (k) => k.audio.speech.create({ model: 'm', input: 'Hi.' }),
    ],
    ['an image', () => ok(picture, lite), (k) => k.images.generate({ model: 'm', prompt: 'p' })],
    ['an image edit', () => ok(picture, lite), (k) => k.images.edit({ model: 'm', image: new Blob([new Uint8Array(4)]), prompt: 'p' })],
    ['the model list', () => ok({ object: 'list', data: [] }, lite), (k) => k.models.list()],
    ['a web search', () => ok({ id: 'w1', object: 'web.search', query: 'q', results: [], usage: { cost: 0.01 } }, lite), (k) => k.web.search('q')],
    ['a web fetch', () => ok({ id: 'w2', object: 'web.fetch', results: [], failed: [], usage: { cost: 0 } }, lite), (k) => k.web.fetch('https://a.com')],
    [
      'a stream',
      () => new Response(streamOf(...sse([chunk('Hi', 'stop')])), { headers: { 'content-type': 'text/event-stream', ...lite } }),
      (k) => k.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true }),
    ],
  ];

  it.each(calls)('works on %s', async (_name, answer, call) => {
    const { data, response } = await call(client([], [answer()])).withResponse();
    expect(response.headers.get('x-keln-mode')).toBe('lite');
    expect(data).toBeDefined();
  });

  it('decodes embeddings and reads speech the same way through withResponse', async () => {
    const embedded = ok({ object: 'list', model: 'm', data: [{ object: 'embedding', index: 0, embedding: 'AACAPwAAAEA=' }], usage: { prompt_tokens: 1, total_tokens: 1 } });
    const vectors = await client([], [embedded]).embeddings.create({ model: 'm', input: 'x' }).withResponse();
    expect(vectors.data.data[0]!.embedding).toEqual([1, 2]);
    const spoken = new Response(new Uint8Array([0xff, 0xfb]), { headers: { 'content-type': 'audio/mpeg', 'x-keln-usage-cost': '0.001', 'x-keln-request-id': 'req-sp' } });
    const { data: audio, request_id } = await client([], [spoken]).audio.speech.create({ model: 'm', input: 'Hi.' }).withResponse();
    expect([audio.usage.cost, audio._request_id, request_id]).toEqual([0.001, 'req-sp', 'req-sp']);
  });

  it('streams through withResponse', async () => {
    const answer = new Response(streamOf(...sse([chunk('Hi'), chunk(undefined, 'stop')])), { headers: { 'content-type': 'text/event-stream', ...SERVED } });
    const { data: stream, response } = await client([], [answer]).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true }).withResponse();
    expect(response).toBe(stream.response);
    expect(read(response.headers)).toEqual(SERVED);
    expect((await collect(stream)).map((c: ChatCompletionChunk) => c.choices[0]!.delta.content)).toEqual(['Hi', undefined]);
  });

  it('throws the failure from withResponse, and leaves no unhandled rejection whichever way a failed call is read', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      const create = () => client([], [error(400, 'model_not_found')]).chat.completions.create({ model: 'm', messages: MESSAGES });
      expect(await create().withResponse().catch((e: unknown) => e)).toBeInstanceOf(BadRequestError);
      expect(await create().catch((e: unknown) => e)).toBeInstanceOf(BadRequestError);
      expect(await create().then(undefined, (e: unknown) => e)).toBeInstanceOf(BadRequestError);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});

describe("Keln's request fields", () => {
  it('sends reasoning_effort, service_tier, web_search_options and code_execution as given, an empty web_search_options too', async () => {
    const seen: Seen[] = [];
    const keln = client(seen, [ok(COMPLETION), ok({ id: 'resp_1', object: 'response', status: 'completed', output: [] })]);
    const body: ChatCompletionCreateParams = {
      model: 'm',
      messages: MESSAGES,
      reasoning_effort: 'none',
      service_tier: 'lite',
      web_search_options: {},
      code_execution: { include_events: true, max_tool_calls: 5, timeout_ms: 60_000, max_output_length: 4096 },
    };
    await keln.chat.completions.create(body);
    expect(seen[0]!.body).toEqual(body);
    await keln.responses.create({ model: 'm', input: 'hi', service_tier: 'standard', reasoning: { effort: 'high' } });
    expect(seen[1]!.body).toEqual({ model: 'm', input: 'hi', service_tier: 'standard', reasoning: { effort: 'high' } });
  });

  it('types them: a mode, level or count that does not exist does not compile', () => {
    // @ts-expect-error: no such mode
    const mode: ChatCompletionCreateParams = { model: 'm', messages: [], service_tier: 'turbo' };
    // @ts-expect-error: no such level
    const level: ChatCompletionCreateParams = { model: 'm', messages: [], reasoning_effort: 'extreme' };
    // @ts-expect-error: a count, not text
    const uses: ChatCompletionCreateParams = { model: 'm', messages: [], web_search_options: { max_uses: 'five' } };
    // @ts-expect-error: a number of milliseconds
    const limit: ChatCompletionCreateParams = { model: 'm', messages: [], code_execution: { timeout_ms: '1m' } };
    const usage: Usage = { prompt_tokens: 1, total_tokens: 2, web_search_requests: 1, code_execution_seconds: 30 };
    expect([mode, level, uses, limit, usage]).toHaveLength(5);
  });

  it('reads the mode and the usage counters from the answer', async () => {
    const answer = { ...COMPLETION, service_tier: 'lite', usage: { ...COMPLETION.usage, web_search_requests: 2, code_execution_seconds: 31 } };
    const completion = await client([], [ok(answer)]).chat.completions.create({ model: 'm', messages: MESSAGES });
    expect([completion.service_tier, completion.usage?.web_search_requests, completion.usage?.code_execution_seconds]).toEqual(['lite', 2, 31]);
  });
});
