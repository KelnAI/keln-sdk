import WebSocket from 'ws';
import { requestIdOf, type ApiResult } from './api-promise.js';
import { KelnApiError, KelnConnectionError, KelnError, KelnTimeoutError, apiError, isKeyInUse, isRetryable } from './errors.js';
import { DEFAULT_API_MAX_RETRIES, platformHeaders, retryDelayMs, shouldRetry } from './retry.js';
import { Stream } from './streaming.js';
import { VERSION, backoffMs, sleep, untilAborted } from './util.js';

export const DEFAULT_BASE_URL = 'https://sandbox.keln.ai';
export const DEFAULT_API_URL = 'https://api.keln.ai';
export const USER_AGENT = `keln-sdk-typescript/${VERSION}`;

export type KelnOptions = {
  /** A Keln API key. Defaults to the `KELN_API_KEY` environment variable. */
  apiKey?: string;
  /**
   * The Sandbox API's address, an `http` or `https` URL. Defaults to `KELN_SANDBOX_URL`, then
   * `https://sandbox.keln.ai`.
   */
  baseUrl?: string;
  /**
   * The address of inference (`keln.chat`, `keln.responses`, `keln.embeddings`, `keln.rerank`, `keln.decisions`,
   * `keln.audio`, `keln.images`), `keln.models` and `keln.web`, an `http` or `https` URL. Defaults to `KELN_API_URL`,
   * then `https://api.keln.ai`.
   */
  apiUrl?: string;
  /**
   * A `fetch` to send every HTTP request through (tests, proxies). Terminal sockets connect to `baseUrl` directly.
   * Defaults to the global `fetch`.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * How many times a failed call tries again. On api.keln.ai: after a transport failure, a `408`, `409`, `429` or
   * `5xx`, default 2. For a sandbox call that is safe to repeat: after a transport failure, a `429`, `502` or `503`,
   * default 5. A `409 idempotency_key_in_use` is waited out and does not count.
   */
  maxRetries?: number;
  /**
   * How long a command's event stream may stay silent before it counts as dropped. The API sends a ping while a
   * stream is idle.
   * Default 45000; `0` turns the timer off.
   */
  streamIdleTimeoutMs?: number;
  /** Reattaches in a row that may deliver nothing before a command's stream fails. Default 5. */
  maxReattachAttempts?: number;
};

export type RequestOptions = {
  query?: URLSearchParams | Record<string, string>;
  json?: unknown;
  body?: Uint8Array | ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** The call can be repeated, whatever its method. */
  safe?: boolean;
};

/** A call on api.keln.ai. */
export type ApiCallOptions = {
  /** Default `POST`. A `GET` sends no body. */
  method?: 'GET' | 'POST';
  json: unknown;
  /** A multipart body in place of `json` (a file upload). It is buffered, so every try sends it whole. */
  form?: FormData;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Milliseconds the call may take in all, retries and waits included. Default: no limit. */
  timeout?: number;
  /** When the call began, `Date.now()`, for one that did work before it sent: its `timeout` counts from here. */
  startedAt?: number;
  /** What the call is, for messages: `chat completion`, `rerank`. */
  operation: string;
};

/** The messages of an error and its causes: `fetch failed: connect ECONNREFUSED`, not just `fetch failed`. */
function describe(error: unknown): string {
  const parts: string[] = [];
  for (let e = error; e !== undefined && e !== null && parts.length < 5; e = (e as Error).cause) {
    parts.push(e instanceof Error ? e.message : String(e));
  }
  return parts.join(': ');
}

/** Headers by lowercase name. A later source's header replaces an earlier one's of the same name, whatever its case. */
function headersOf(...sources: Array<Record<string, string> | undefined>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) headers[name.toLowerCase()] = value;
  }
  return headers;
}

/** An address the SDK sends to, without its trailing slashes. Anything but an http or https URL throws `KelnError`. */
function address(option: string, variable: string, value: string): string {
  let protocol: string | undefined;
  try {
    protocol = new URL(value).protocol;
  } catch {
    protocol = undefined;
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new KelnError(`${option} (or ${variable}) must be an http or https URL.`);
  }
  return value.replace(/\/+$/, '');
}

/** A call's deadline and signal, made once and shared by every step of the call. */
type Scope = {
  deadline: number | undefined;
  /** The call's `timeout`, as a signal. */
  timer: AbortSignal | undefined;
  /** Aborts on the caller's signal, the timeout, or the SDK's own signal. */
  signal: AbortSignal | undefined;
  /** Why the call stopped: the caller's reason, or `KelnTimeoutError` for the timeout. */
  reason: () => unknown;
};

function scopeOf(options: ApiCallOptions, own: AbortSignal | undefined): Scope {
  const deadline = options.timeout === undefined ? undefined : (options.startedAt ?? Date.now()) + options.timeout;
  const timer = deadline === undefined ? undefined : AbortSignal.timeout(Math.max(deadline - Date.now(), 0));
  const signals = [options.signal, timer, own].filter((s): s is AbortSignal => s !== undefined);
  const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  const reason = (): unknown => {
    if (options.signal?.aborted === true) return options.signal.reason;
    if (timer?.aborted === true) return new KelnTimeoutError(`Keln ${options.operation} ran past its timeout.`);
    return own?.reason;
  };
  return { deadline, timer, signal, reason };
}

/**
 * Every call to the API. The key lives in a private field here and goes only to `baseUrl` and `apiUrl`, so it cannot
 * reach a log through this object, and any text that comes back passes `redact` on its way into an exception.
 */
export class Api {
  readonly baseUrl: string;
  readonly apiUrl: string;
  readonly maxRetries: number;
  readonly apiMaxRetries: number;
  readonly streamIdleTimeoutMs: number;
  readonly maxReattachAttempts: number;
  readonly #apiKey: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: KelnOptions) {
    const apiKey = options.apiKey || process.env.KELN_API_KEY;
    if (!apiKey) throw new KelnError('No Keln API key: pass apiKey, or set KELN_API_KEY.');
    if (options.maxRetries !== undefined && !(Number.isInteger(options.maxRetries) && options.maxRetries >= 0)) {
      throw new KelnError('maxRetries must be a non-negative integer.');
    }
    this.#apiKey = apiKey;
    this.baseUrl = address('baseUrl', 'KELN_SANDBOX_URL', options.baseUrl || process.env.KELN_SANDBOX_URL || DEFAULT_BASE_URL);
    this.apiUrl = address('apiUrl', 'KELN_API_URL', options.apiUrl || process.env.KELN_API_URL || DEFAULT_API_URL);
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.maxRetries = options.maxRetries ?? 5;
    this.apiMaxRetries = options.maxRetries ?? DEFAULT_API_MAX_RETRIES;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 45_000;
    this.maxReattachAttempts = options.maxReattachAttempts ?? 5;
  }

  redact(text: string): string {
    return text.replaceAll(this.#apiKey, '[redacted]');
  }

  /** A transport failure as a `KelnConnectionError`. A cause whose text holds the key is left out. */
  connectionError(cause: unknown, message = 'Could not reach the Keln Sandbox API'): KelnConnectionError {
    const text = describe(cause);
    const clean = this.redact(text);
    return new KelnConnectionError(`${message}: ${clean}`, cause instanceof Error && clean === text ? { cause } : {});
  }

  /**
   * Runs `attempt`, trying again by the Sandbox API's retry rules when `safe` is true. An abort ends it at once with the
   * signal's reason, and anything that is not one of this SDK's errors is a transport failure. A `409
   * idempotency_key_in_use` means the first request with the key has not finished: it is waited out, for as long as
   * `Retry-After` says or with the usual backoff, and does not count against `maxRetries`.
   */
  async retrying<T>(safe: boolean, signal: AbortSignal | undefined, attempt: () => Promise<T>): Promise<T> {
    let retries = 0;
    let waits = 0;
    while (true) {
      try {
        return await attempt();
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        const failure = error instanceof KelnError ? error : this.connectionError(error);
        if (!safe) throw failure;
        const retryAfter = failure instanceof KelnApiError ? failure.retryAfter : undefined;
        if (isKeyInUse(failure)) {
          waits += 1;
          await sleep(backoffMs(waits, retryAfter), signal);
          continue;
        }
        retries += 1;
        if (retries > this.maxRetries || !isRetryable(failure)) throw failure;
        await sleep(backoffMs(retries, retryAfter), signal);
      }
    }
  }

  /**
   * Sends one call, with its retries. A non-2xx answer throws `KelnApiError` built from the complete body. `read`
   * runs inside the retries, so an answer lost halfway is asked for again; without it the caller gets the response
   * with its body unread.
   */
  async request(method: string, path: string, options?: RequestOptions): Promise<Response>;
  async request<T>(method: string, path: string, options: RequestOptions, read: (response: Response) => Promise<T>): Promise<T>;
  async request<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
    read?: (response: Response) => Promise<T>,
  ): Promise<T | Response> {
    let url = `${path.startsWith('/v1/web/') ? this.apiUrl : this.baseUrl}${path}`;
    if (options.query !== undefined) {
      const query = new URLSearchParams(options.query).toString();
      if (query !== '') url += `?${query}`;
    }
    const headers = headersOf({ authorization: `Bearer ${this.#apiKey}`, 'user-agent': USER_AGENT, ...platformHeaders() }, options.headers);
    let body: Uint8Array | ReadableStream<Uint8Array> | string | undefined = options.body;
    if (options.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    }
    // The API never redirects; following one would send the key to another address.
    const init: RequestInit & { duplex?: 'half' } = { method, headers, redirect: 'manual' };
    if (body !== undefined) init.body = body as NonNullable<RequestInit['body']>;
    if (body instanceof ReadableStream) init.duplex = 'half'; // a streamed upload
    if (options.signal !== undefined) init.signal = options.signal;
    const safe = options.safe === true || method === 'GET' || method === 'DELETE' || headers['idempotency-key'] !== undefined;
    return await this.retrying(safe, options.signal, async () => {
      const response = await this.#fetch(url, init);
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw apiError(response.status, this.redact(text), response.headers.get('retry-after'), response.headers);
      }
      return read === undefined ? response : await read(response);
    });
  }

  /** A call whose answer is a JSON object. */
  async json<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    return await this.request(method, path, options, async (response) => {
      const text = await response.text();
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        value = undefined;
      }
      if (value === null || typeof value !== 'object') {
        throw new KelnApiError({
          status: response.status,
          message: 'The response body is not a JSON object.',
          body: this.redact(text),
        });
      }
      return value as T;
    });
  }

  /**
   * One call on api.keln.ai, with its retries (retry.ts): a transport failure, a `408`, `409`, `429` or `5xx` goes
   * round again, up to `apiMaxRetries` times, the try number in `x-keln-retry-count`. `read` runs inside the retries,
   * so an answer lost halfway is asked for again; without it the caller gets the response with its body unread (a
   * stream, which is not retried once it starts). `options.timeout` bounds the whole call; a wait it cannot cover throws
   * the failure at once. An abort of `options.signal` throws its reason.
   */
  async apiCall(path: string, options: ApiCallOptions): Promise<Response>;
  async apiCall<T>(path: string, options: ApiCallOptions, read: (response: Response) => Promise<T>): Promise<T>;
  async apiCall<T>(path: string, options: ApiCallOptions, read?: (response: Response) => Promise<T>): Promise<T | Response> {
    return (await this.#apiCall(path, options, read, undefined)).value;
  }

  /** A streamed answer on api.keln.ai. Opening it retries; once it has started, a failure throws. */
  async apiStream<T>(path: string, options: ApiCallOptions): Promise<ApiResult<Stream<T>>> {
    const controller = new AbortController();
    const sent = { ...options, headers: headersOf({ accept: 'text/event-stream' }, options.headers) };
    const { value, timer } = await this.#apiCall<Response>(path, sent, undefined, controller.signal);
    const stream = new Stream<T>(value, controller, options.operation, {
      timeout: timer,
      signal: options.signal,
      redact: (text) => this.redact(text),
    });
    return { data: stream, response: value };
  }

  /**
   * Work a call does before it sends, such as reading an upload into memory, under the call's `signal` and `timeout`
   * (counted from `options.startedAt`): an abort throws the signal's reason, and the timeout `KelnTimeoutError`, at
   * once. `work` gets a signal that aborts then, to stop what it reads.
   */
  async before<T>(options: ApiCallOptions, work: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
    const { signal, reason } = scopeOf(options, undefined);
    if (signal === undefined) return await work(undefined);
    try {
      return await untilAborted(work(signal), signal, () => {});
    } catch (error) {
      if (signal.aborted) throw reason();
      throw error;
    }
  }

  async #apiCall<T>(
    path: string,
    options: ApiCallOptions,
    read: ((response: Response) => Promise<T>) | undefined,
    own: AbortSignal | undefined,
  ): Promise<{ value: T | Response; timer: AbortSignal | undefined }> {
    let url = `${this.apiUrl}${path}`;
    if (options.query !== undefined) {
      const query = new URLSearchParams(options.query).toString();
      if (query !== '') url += `?${query}`;
    }
    const { deadline, timer, signal, reason } = scopeOf(options, own);
    const method = options.method ?? 'POST';
    // A form sets its own content type, with the boundary, when fetch sends it.
    const body: string | FormData | undefined = method === 'GET' ? undefined : (options.form ?? JSON.stringify(options.json));
    for (let retriesTaken = 0; ; retriesTaken++) {
      const headers = headersOf(
        {
          authorization: `Bearer ${this.#apiKey}`,
          'user-agent': USER_AGENT,
          ...(typeof body === 'string' && { 'content-type': 'application/json' }),
          ...platformHeaders(),
          'x-keln-retry-count': String(retriesTaken),
        },
        options.headers,
      );
      // The API never redirects; following one would send the key to another address.
      const init: RequestInit = { method, headers, redirect: 'manual' };
      if (body !== undefined) init.body = body;
      if (signal !== undefined) init.signal = signal;
      let failure: KelnError;
      let wait: number;
      try {
        const response = await this.#fetch(url, init);
        if (response.ok) return { value: read === undefined ? response : await read(response), timer };
        const text = await response.text().catch(() => '');
        failure = apiError(response.status, this.redact(text), response.headers.get('retry-after'), response.headers);
        if (retriesTaken >= this.apiMaxRetries || !shouldRetry(response.status, response.headers)) throw failure;
        wait = retryDelayMs(retriesTaken, response.headers);
      } catch (error) {
        if (signal?.aborted) throw reason();
        if (error instanceof KelnApiError) throw error;
        failure = error instanceof KelnError ? error : this.connectionError(error, `Keln ${options.operation} failed`);
        if (retriesTaken >= this.apiMaxRetries) throw failure;
        wait = retryDelayMs(retriesTaken, undefined);
      }
      if (deadline !== undefined && wait >= deadline - Date.now()) throw failure;
      try {
        await sleep(wait, signal);
      } catch {
        throw reason();
      }
    }
  }

  /** A call on api.keln.ai whose answer is a JSON object, with the API's id for the request on it as `_request_id`. */
  async apiJson<T extends object>(path: string, options: ApiCallOptions): Promise<ApiResult<T>> {
    return await this.apiCall(path, options, async (response) => {
      const text = await response.text();
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        value = undefined;
      }
      const requestId = requestIdOf(response.headers);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new KelnApiError({
          status: undefined,
          message: `The ${options.operation} response body is not a JSON object.`,
          body: this.redact(text),
          requestId,
        });
      }
      Object.defineProperty(value, '_request_id', { value: requestId, enumerable: false, writable: false });
      return { data: value as T, response };
    });
  }

  /** A call on api.keln.ai whose answer is plain text (a transcription as `text`, `srt` or `vtt`). */
  async apiText(path: string, options: ApiCallOptions): Promise<ApiResult<string>> {
    return await this.apiCall(path, options, async (response) => ({ data: await response.text(), response }));
  }

  /** A call on api.keln.ai whose answer is bytes (speech's audio). Read whole inside the retries. */
  async apiBytes(path: string, options: ApiCallOptions): Promise<ApiResult<Uint8Array>> {
    return await this.apiCall(path, options, async (response) => ({
      data: new Uint8Array(await response.arrayBuffer()),
      response,
    }));
  }

  /** A call whose answer has nothing to read. */
  async send(method: string, path: string, options: RequestOptions = {}): Promise<void> {
    await this.request(method, path, options, async (response) => {
      await response.arrayBuffer();
    });
  }

  /**
   * A WebSocket to `path`, connecting, straight to `baseUrl`: it does not go through `fetch`. No size limit and no
   * handshake timeout of ours: the caller's signal decides.
   */
  webSocket(path: string): WebSocket {
    return new WebSocket(`${this.baseUrl.replace(/^http/, 'ws')}${path}`, {
      headers: { authorization: `Bearer ${this.#apiKey}`, 'user-agent': USER_AGENT },
      maxPayload: 0,
      followRedirects: false,
      perMessageDeflate: false,
    });
  }
}
