/**
 * What a call on api.keln.ai returns: await it for the answer, or call `withResponse()` for the answer beside the HTTP
 * response it came in.
 */
import { requestIdOf } from './errors.js';

export { requestIdOf };

/** A call's answer and the HTTP response it came in, its body already read into the answer. */
export type ApiResult<T> = { data: T; response: Response };

/**
 * Await it for the answer. `withResponse()` gives the answer with its HTTP response, whose headers say how Keln served
 * the call: `x-keln-mode` (`standard` or `lite`), `x-keln-lite-fallback` (why a lite request ran in standard mode),
 * `x-keln-inert-params` (the fields Keln accepted and did not act on), and the key's allowance in
 * `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests` and `x-ratelimit-reset-requests`.
 */
export class ApiPromise<T> extends Promise<T> {
  readonly #result: Promise<ApiResult<T>>;

  constructor(result: Promise<ApiResult<T>>) {
    // Settled at once with nothing: `then`, `catch` and `finally` read `result` instead, so a failure reaches only the
    // code that awaits it, whichever way it does.
    super((resolve) => {
      resolve(undefined as T);
    });
    this.#result = result;
  }

  /** The answer, its HTTP response, and the API's id for the request (`x-keln-request-id`). */
  async withResponse(): Promise<{ data: T; response: Response; request_id: string | undefined }> {
    const { data, response } = await this.#result;
    return { data, response, request_id: requestIdOf(response.headers) };
  }

  override then<A = T, B = never>(
    onfulfilled?: ((value: T) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.#result.then((result) => result.data).then(onfulfilled, onrejected);
  }

  override catch<B = never>(onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<T | B> {
    return this.then(undefined, onrejected);
  }

  override finally(onfinally?: (() => void) | null): Promise<T> {
    return this.then().finally(onfinally);
  }
}
