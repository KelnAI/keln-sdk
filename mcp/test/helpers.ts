import type { KelnOptions } from '@keln.ai/sdk';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach } from 'vitest';
import { FAKE_KEY, FakeKeln } from '../../sdk/typescript/test/fake-keln.js';
import { serverFactory } from '../src/server.js';

export { FAKE_KEY };

export type ToolAnswer = {
  isError: boolean;
  /** The result's first text block. */
  text: string;
  /** That text, parsed. */
  json: any;
  /** Every content block, as sent. */
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  /** The structured result, when the tool sent one. */
  structured: unknown;
};

export type ServerContext = {
  fake: FakeKeln;
  client: Client;
  /** Calls a tool through the MCP client. */
  call: (name: string, args?: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolAnswer>;
  /** The same, on a server with other client options: a bad address, say. */
  connect: (options: KelnOptions) => Promise<ServerContext['call']>;
};

function answer(result: Awaited<ReturnType<Client['callTool']>>): ToolAnswer {
  const content = result.content as { type: string; text: string }[];
  const text = content[0]?.text ?? '';
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    isError: result.isError === true,
    text,
    json,
    content: result.content as ToolAnswer['content'],
    structured: (result as { structuredContent?: unknown }).structuredContent,
  };
}

/** A fresh fake API, and a real MCP client joined to a real server by the library's in-memory transport, per test. */
export function useServer(): ServerContext {
  const context = {} as ServerContext;
  const clients: Client[] = [];

  context.connect = async (options) => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = serverFactory({ apiKey: FAKE_KEY, baseUrl: context.fake.url, streamIdleTimeoutMs: 2000, ...options })();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    clients.push(client);
    context.client = client;
    return async (name, args = {}, signal) => {
      return answer(await client.callTool({ name, arguments: args }, signal === undefined ? {} : { signal }));
    };
  };

  beforeEach(async () => {
    context.fake = await new FakeKeln().start();
    context.call = await context.connect({});
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await context.fake.stop();
  });

  return context;
}

export async function eventually(check: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`condition not met within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
