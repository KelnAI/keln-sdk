/** One Server-Sent Event: its `event` name, its joined `data` lines, and the last `id` seen on the stream. */
export type ServerSentEvent = {
  event: string;
  data: string;
  id: string | undefined;
};

/** No byte arrived for `idleTimeoutMs`. The API sends a ping while a stream is idle: this is a dead connection. */
export class StreamIdleError extends Error {
  constructor(idleTimeoutMs: number) {
    super(`no byte arrived on the event stream for ${idleTimeoutMs} ms`);
    this.name = 'StreamIdleError';
  }
}

function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> {
  if (!(idleTimeoutMs > 0)) return reader.read();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new StreamIdleError(idleTimeoutMs));
      reader.cancel().catch(() => {});
    }, idleTimeoutMs);
    reader.read().then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Reads an event stream by the Server-Sent Events rules the API needs: `id`, `event`, multi-line `data`, comments
 * (`: ping`), dispatch on a blank line, and CR, LF or CRLF line ends. An event cut off by the end of the stream is not
 * dispatched, as the rules say; a reattach with `Last-Event-ID` delivers it again. `onBytes` runs on every chunk that
 * arrives, a ping included, so a caller can tell a quiet stream from a dead one.
 *
 * Each chunk is scanned once, so a large event (a picture as base64) takes time in proportion to its size. A CR ends
 * its line at once; an LF that opens the next chunk after it is the rest of that CRLF.
 */
export async function* readEventStream(
  body: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
  onBytes?: () => void,
): AsyncGenerator<ServerSentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  /** The start of a line that the chunks so far have not ended, in pieces, joined once when it ends. */
  const pieces: string[] = [];
  /** The last chunk ended with a CR, so an LF that opens the next one belongs to it. */
  let afterCR = false;
  let eventName = '';
  let data: string[] = [];
  let hasData = false;
  let lastId: string | undefined;
  let finished = false;
  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs);
      if (done) {
        finished = true;
        return;
      }
      onBytes?.();
      const text = decoder.decode(value, { stream: true });
      if (text === '') continue; // the first bytes of a character that the next chunk completes
      let start = afterCR && text.charCodeAt(0) === 10 ? 1 : 0;
      afterCR = false;
      for (let index = start; index < text.length; index++) {
        const c = text.charCodeAt(index);
        if (c !== 10 && c !== 13) continue;
        const end = index;
        if (c === 13) {
          if (index + 1 === text.length) afterCR = true;
          else if (text.charCodeAt(index + 1) === 10) index++;
        }
        let line = text.slice(start, end);
        if (pieces.length > 0) {
          pieces.push(line);
          line = pieces.join('');
          pieces.length = 0;
        }
        start = index + 1;
        if (line === '') {
          if (hasData) {
            yield { event: eventName === '' ? 'message' : eventName, data: data.join('\n'), id: lastId };
          }
          eventName = '';
          data = [];
          hasData = false;
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let fieldValue = colon === -1 ? '' : line.slice(colon + 1);
        if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
        if (field === 'event') {
          eventName = fieldValue;
        } else if (field === 'data') {
          data.push(fieldValue);
          hasData = true;
        } else if (field === 'id' && !fieldValue.includes('\0')) {
          lastId = fieldValue;
        }
      }
      if (start < text.length) pieces.push(text.slice(start));
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // A read the idle timer gave up on may still be pending; the cancel above already ended the stream.
    }
  }
}
