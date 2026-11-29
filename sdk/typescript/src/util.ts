import { randomUUID } from 'node:crypto';

export const VERSION = '0.1.0';

/** Scales every retry, reattach and poll wait. It is not part of the package's API. */
export const waitScale = { factor: 1 };

/** Waits `ms` milliseconds; rejects with the signal's reason when it aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  ms *= waitScale.factor;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The wait before retry `attempt` (1-based): the API's `Retry-After` when it sent one, else 0.5 s doubling to 5 s. */
export function backoffMs(attempt: number, retryAfterSeconds: number | undefined): number {
  if (retryAfterSeconds !== undefined) return Math.max(retryAfterSeconds, 0) * 1000;
  return Math.min(500 * 2 ** Math.max(attempt - 1, 0), 5000);
}

/**
 * Settles with `promise`, or rejects with the signal's reason as soon as it aborts. `onAbort` runs once, on abort,
 * to clean up whatever `promise` was doing; `promise` itself keeps running.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, onAbort: () => void): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    onAbort();
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      onAbort();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

export function sandboxPath(sandboxId: string): string {
  return `/v1/sandboxes/${encodeURIComponent(sandboxId)}`;
}

export function imagePath(imageId: string): string {
  return `/v1/images/${encodeURIComponent(imageId)}`;
}

export function newIdempotencyKey(): string {
  return `keln-sdk-ts-${randomUUID()}`;
}

/** A UTF-8 decoder that keeps a leading byte order mark, so a file's text is exactly what the file holds. */
export function utf8Decoder() {
  return new TextDecoder('utf-8', { ignoreBOM: true });
}
