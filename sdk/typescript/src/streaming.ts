// Portions adapted from openai-node (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
/**
 * A streamed inference answer: its chunks or events, one at a time.
 *
 * The loop stops at `data: [DONE]`, throws on a chunk that carries `error` (Keln's `stream_interrupted` is one), and
 * yields every other event's data. A transport failure throws `KelnConnectionError`, the call's `timeout`
 * `KelnTimeoutError`, and an abort of the call's signal the signal's reason.
 *
 * A stream is not retried once its answer has started. The request that opens it is.
 */
import { KelnApiError, KelnConnectionError, KelnError, KelnTimeoutError, streamError } from './errors.js';
import { readEventStream } from './sse.js';

/** How a stream reads its answer. The inference calls set it. */
export type StreamOptions = {
  /** The call's `timeout` as a signal: when it fires, the stream throws `KelnTimeoutError`. */
  timeout?: AbortSignal | undefined;
  /** The call's own signal: when it aborts, the stream throws its reason. */
  signal?: AbortSignal | undefined;
  /** Takes the API key out of text that goes into an exception. */
  redact?: ((text: string) => string) | undefined;
};

export class Stream<T> implements AsyncIterable<T> {
  /** The API's id for the request (`x-keln-request-id`). */
  readonly requestId: string | undefined;
  /** Aborting it closes the stream and its connection. */
  readonly controller: AbortController;
  readonly response: Response;
  readonly #operation: string;
  readonly #options: StreamOptions;
  #consumed = false;

  /** Made by the inference calls. */
  constructor(response: Response, controller: AbortController, operation: string, options: StreamOptions = {}) {
    this.response = response;
    this.controller = controller;
    this.requestId = response.headers.get('x-keln-request-id') ?? response.headers.get('x-request-id') ?? undefined;
    this.#operation = operation;
    this.#options = options;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.#consumed) throw new KelnError('A stream can be read once, and this one has been read.');
    this.#consumed = true;
    const { signal, timeout } = this.#options;
    const redact = this.#options.redact ?? ((text: string): string => text);
    const body = this.response.body;
    if (body === null) return;
    try {
      for await (const sse of readEventStream(body, 0)) {
        if (sse.data.startsWith('[DONE]')) return;
        let data: unknown;
        try {
          data = JSON.parse(sse.data);
        } catch {
          throw new KelnApiError({
            status: undefined,
            message: `A ${this.#operation} stream event carries data that is not JSON.`,
            body: redact(sse.data),
            requestId: this.requestId,
          });
        }
        if (data !== null && typeof data === 'object' && (data as { error?: unknown }).error) {
          throw streamError(data as Record<string, unknown>, sse.data, this.requestId, redact);
        }
        yield data as T;
      }
    } catch (error) {
      if (error instanceof KelnApiError) throw error;
      if (signal?.aborted === true) throw signal.reason;
      if (timeout?.aborted === true) throw new KelnTimeoutError(`Keln ${this.#operation} ran past its timeout.`);
      if (this.controller.signal.aborted) throw this.controller.signal.reason;
      throw new KelnConnectionError(`Keln ${this.#operation} failed: the connection closed before the stream finished`, { cause: error });
    } finally {
      this.controller.abort();
    }
  }
}
