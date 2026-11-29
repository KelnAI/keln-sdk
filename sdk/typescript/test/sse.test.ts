import { describe, expect, it } from 'vitest';
import { readEventStream, StreamIdleError, type ServerSentEvent } from '../src/sse.js';
import { collect, streamOf } from './helpers.js';

const read = (stream: ReadableStream<Uint8Array>, idleMs = 0): Promise<ServerSentEvent[]> => collect(readEventStream(stream, idleMs));

describe('readEventStream', () => {
  it('reads id, event and data, skipping comments', async () => {
    const events = await read(
      streamOf(': ping\n\nid: 1\nevent: started\ndata: {"command_id":"cmd_x","pid":4}\n\nid: 2\nevent: exit\ndata: {}\n\n'),
    );
    expect(events).toEqual([
      { event: 'started', data: '{"command_id":"cmd_x","pid":4}', id: '1' },
      { event: 'exit', data: '{}', id: '2' },
    ]);
  });

  it('joins multi-line data and accepts CRLF, CR and LF line ends, split anywhere', async () => {
    const events = await read(streamOf('id: 7\r', '\nevent: a\rdata: x\r\ndata', ': y\n', '\r\n', 'data:z\n\n'));
    expect(events).toEqual([
      { event: 'a', data: 'x\ny', id: '7' },
      { event: 'message', data: 'z', id: '7' },
    ]);
  });

  it('decodes a multi-byte character split across chunks', async () => {
    const bytes = new TextEncoder().encode('data: é\n\n');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 7));
        controller.enqueue(bytes.slice(7));
        controller.close();
      },
    });
    expect((await read(stream))[0]?.data).toBe('é');
  });

  it('drops an event the stream cut off before its blank line', async () => {
    const events = await read(streamOf('id: 1\nevent: stdout\ndata: {}\n\nid: 2\nevent: exit\ndata: {"exit_code":0}\n'));
    expect(events.map((e) => e.id)).toEqual(['1']);
  });

  it('keeps the last id for events without one (an error event)', async () => {
    const events = await read(streamOf('id: 3\nevent: stdout\ndata: {}\n\nevent: error\ndata: {"error":{}}\n\n'));
    expect(events[1]).toEqual({ event: 'error', data: '{"error":{}}', id: '3' });
  });

  it('fails with StreamIdleError when no byte arrives in time', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('id: 1\nevent: stdout\ndata: {}\n\n'));
      },
    });
    const seen: ServerSentEvent[] = [];
    await expect(
      (async () => {
        for await (const event of readEventStream(stream, 50)) seen.push(event);
      })(),
    ).rejects.toBeInstanceOf(StreamIdleError);
    expect(seen).toHaveLength(1);
  });

  it('reports every chunk, a ping included', async () => {
    let chunks = 0;
    await collect(readEventStream(streamOf(': ping\n\n', ': ping\n\n'), 0, () => (chunks += 1)));
    expect(chunks).toBe(2);
  });

  it('dispatches an event whose blank line is a lone CR at the end of the stream', async () => {
    expect(await read(streamOf('data: a\r\r'))).toEqual([{ event: 'message', data: 'a', id: undefined }]);
    expect(await read(streamOf('id: 4\revent: exit\rdata: {}\r', '\r'))).toEqual([{ event: 'exit', data: '{}', id: '4' }]);
  });

  it('dispatches an event whose blank line is a lone CR at the end of a chunk, without waiting for the next', async () => {
    const encoder = new TextEncoder();
    let release = (): void => {};
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode('data: a\r\r'));
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        controller.enqueue(encoder.encode('data: x\r'));
        controller.enqueue(encoder.encode('\ndata: y\r\n\r\n'));
        controller.close();
      },
    });
    const events = readEventStream(body, 0)[Symbol.asyncIterator]();
    const first = await Promise.race([events.next(), new Promise((resolve) => setTimeout(() => resolve('still waiting'), 500))]);
    release();
    expect(first).toEqual({ done: false, value: { event: 'message', data: 'a', id: undefined } });
    // The LF that opens a chunk ends the CRLF the last chunk began: one event, `x` and `y`, not two.
    expect(await collect({ [Symbol.asyncIterator]: () => events })).toEqual([{ event: 'message', data: 'x\ny', id: undefined }]);
  });

  it('reads a large event in time that grows with its size, not its square', async () => {
    // A streamed picture is one event of several megabytes, arriving in pieces the size of a TLS record.
    const size = 8 * 1024 * 1024;
    const bytes = new TextEncoder().encode(`event: image_generation.completed\ndata: {"b64_json":"${'A'.repeat(size)}"}\n\ndata: [DONE]\n\n`);
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.subarray(offset, offset + 16 * 1024));
        offset += 16 * 1024;
      },
    });
    const started = performance.now();
    const events = await read(body);
    const ms = performance.now() - started;
    expect(events.map((e) => e.data.length)).toEqual([size + 15, 6]);
    // The decoder must stay linear in the line's length: scanning the whole line again on every piece would not be.
    expect(ms).toBeLessThan(1500);
  }, 60_000);
});
