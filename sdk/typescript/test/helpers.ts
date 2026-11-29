import { afterEach, beforeEach } from 'vitest';
import { Keln, type KelnOptions, type Sandbox } from '../src/index.js';
import { waitScale } from '../src/util.js';
import { FAKE_KEY, FakeKeln, type FakeSandbox } from './fake-keln.js';

export type FakeContext = {
  fake: FakeKeln;
  /** A client that reaches the fake. */
  keln: (options?: KelnOptions) => Keln;
  /** A sandbox that exists, and the fake's own view of it. */
  sandbox: (body?: Record<string, unknown>) => Promise<{ sandbox: Sandbox; fakeSandbox: FakeSandbox }>;
};

/** A fresh fake API per test; retry and poll waits shrunk 100 times so drops and reattaches run quickly. */
export function useFake(): FakeContext {
  const context = {} as FakeContext;
  beforeEach(async () => {
    waitScale.factor = 0.01;
    context.fake = await new FakeKeln().start();
    context.keln = (options = {}) => new Keln({ apiKey: FAKE_KEY, baseUrl: context.fake.url, streamIdleTimeoutMs: 2000, ...options });
    context.sandbox = async (body = {}) => {
      const fakeSandbox = context.fake.addSandbox(body);
      return { sandbox: await context.keln().sandboxes.get(fakeSandbox.id), fakeSandbox };
    };
  });
  afterEach(async () => {
    waitScale.factor = 1;
    await context.fake.stop();
  });
  return context;
}

export const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** Everything an async iterable yields. */
export async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

export function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

/** The rejection of `promise`, or an error when it resolves. */
export async function failure(promise: PromiseLike<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

/** Rejects if `promise` has not settled within `ms`: an abort that waits for the server is a bug. */
export async function within<T>(ms: number, promise: PromiseLike<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not settled within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([Promise.resolve(promise), limit]);
  } finally {
    clearTimeout(timer);
  }
}

export async function eventually(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`condition not met within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
