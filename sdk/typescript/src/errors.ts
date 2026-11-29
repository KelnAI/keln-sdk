// Portions adapted from openai-node (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
/** Everything this SDK raises, except the reason of an aborted `AbortSignal`. */
export class KelnError extends Error {
  /** The specific cause. `code` is the field to branch on; messages are for people. */
  readonly code: string | undefined;
  /**
   * The command a failure happened to, once the API has named it. That command may still be running:
   * `sandbox.commands.get(commandId)` reaches it again. `undefined` for a failure that is not a command's.
   */
  commandId: string | undefined;

  constructor(message: string, options: { code?: string | undefined; cause?: unknown; commandId?: string | undefined } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.commandId = options.commandId;
  }
}

/**
 * The API answered with an error: a non-2xx status, or an error inside a stream (an `error` event on a command's
 * stream, or a chunk carrying `error`, such as Keln's `stream_interrupted`). A non-2xx answer throws the subclass named
 * for its status (`RateLimitError` for a 429).
 */
export class KelnApiError extends KelnError {
  /** The HTTP status; `undefined` for an error inside a stream. */
  readonly status: number | undefined;
  /** The API's `error.type`, the class, such as `not_found_error`. */
  readonly type: string | undefined;
  /** The request field at fault, when the API names one. */
  readonly param: string | undefined;
  /** Seconds from `Retry-After`, when the API sent it. */
  readonly retryAfter: number | undefined;
  /** The complete response body (or the event's data), as received. */
  readonly body: string;
  /** The API's id for the request (`x-keln-request-id`), when it sent one: quote it to support. */
  readonly requestId: string | undefined;
  /** The answer's headers, for an HTTP error. */
  readonly headers: Headers | undefined;

  constructor(fields: {
    status: number | undefined;
    code?: string | undefined;
    type?: string | undefined;
    param?: string | undefined;
    message: string;
    retryAfter?: number | undefined;
    body: string;
    requestId?: string | undefined;
    headers?: Headers | undefined;
  }) {
    super(fields.message, { code: fields.code });
    this.status = fields.status;
    this.type = fields.type;
    this.param = fields.param;
    this.retryAfter = fields.retryAfter;
    this.body = fields.body;
    this.requestId = fields.requestId;
    this.headers = fields.headers;
  }
}

// One class per status, so a caller can branch on `instanceof RateLimitError`.
/** 400. */
export class BadRequestError extends KelnApiError {}
/** 401. */
export class AuthenticationError extends KelnApiError {}
/** 403. */
export class PermissionDeniedError extends KelnApiError {}
/** 404. */
export class NotFoundError extends KelnApiError {}
/** 409. */
export class ConflictError extends KelnApiError {}
/** 422. */
export class UnprocessableEntityError extends KelnApiError {}
/** 429. */
export class RateLimitError extends KelnApiError {}
/** Any 5xx. */
export class InternalServerError extends KelnApiError {}

function errorClass(status: number | undefined): typeof KelnApiError {
  if (status === undefined) return KelnApiError;
  if (status === 400) return BadRequestError;
  if (status === 401) return AuthenticationError;
  if (status === 403) return PermissionDeniedError;
  if (status === 404) return NotFoundError;
  if (status === 409) return ConflictError;
  if (status === 422) return UnprocessableEntityError;
  if (status === 429) return RateLimitError;
  if (status >= 500) return InternalServerError;
  return KelnApiError;
}

/** The API could not be reached, or its answer could not be read to the end. */
export class KelnConnectionError extends KelnError {}

/** A call ran past its `timeout`. */
export class KelnTimeoutError extends KelnError {}

function field(error: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = error?.[name];
  return typeof value === 'string' ? value : undefined;
}

/** The `error` object of a body, or `undefined` when it does not have the API's error shape. */
function errorObject(text: string): Record<string, unknown> | undefined {
  try {
    const error = (JSON.parse(text) as { error?: unknown } | null)?.error;
    return error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The API's id for a request, from its answer's headers: `x-keln-request-id`, else `x-request-id`. */
export function requestIdOf(headers: Headers | undefined): string | undefined {
  return headers?.get('x-keln-request-id') ?? headers?.get('x-request-id') ?? undefined;
}

/**
 * The error for an HTTP answer (`status`), or for an `error` event, which has no status. A body without the API's
 * error shape (a proxy in between, say) gives the message its start and `body` all of it.
 */
export function apiError(
  status: number | undefined,
  text: string,
  retryAfterHeader?: string | null,
  headers?: Headers,
): KelnApiError {
  const error = errorObject(text);
  const seconds = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
  const ErrorClass = errorClass(status);
  return new ErrorClass({
    status,
    code: field(error, 'code'),
    type: field(error, 'type'),
    param: field(error, 'param'),
    message:
      field(error, 'message') ??
      (text.trim().slice(0, 2000) ||
        (typeof status === 'number' ? `The response (${status}) has an empty body.` : 'The error event has an empty body.')),
    retryAfter: Number.isFinite(seconds) ? seconds : undefined,
    body: text,
    requestId: requestIdOf(headers),
    headers,
  });
}

/**
 * The error a streamed answer ends with after its 200: a chunk carrying `error`, such as Keln's `stream_interrupted`.
 * `redact` takes the API key out of every text the error keeps.
 */
export function streamError(
  data: Record<string, unknown>,
  raw: string,
  requestId: string | undefined,
  redact: (text: string) => string,
): KelnApiError {
  const error = data.error !== null && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : undefined;
  const text = (name: string): string | undefined => {
    const value = field(error, name);
    return value === undefined ? undefined : redact(value);
  };
  return new KelnApiError({
    status: undefined,
    code: text('code'),
    type: text('type'),
    param: text('param'),
    message: text('message') || 'The stream ended with an error.',
    body: redact(raw),
    requestId,
  });
}

/** Whether an error is a `409 idempotency_key_in_use`: the first request with that key has not finished yet. */
export function isKeyInUse(error: unknown): boolean {
  return error instanceof KelnApiError && error.status === 409 && error.code === 'idempotency_key_in_use';
}

/** What a safe call may try again: transport failures, 429, 502, 503, and a key still in use. */
export function isRetryable(error: unknown): boolean {
  if (error instanceof KelnConnectionError) return true;
  if (!(error instanceof KelnApiError)) return false;
  return error.status === 429 || error.status === 502 || error.status === 503 || isKeyInUse(error);
}
