import type { IncomingMessage } from 'node:http';
import type WebSocket from 'ws';
import type { Api } from './api.js';
import { apiError } from './errors.js';
import type { CallOptions, ListData, TerminalData, TerminalState } from './types.js';
import { sandboxPath } from './util.js';

/** A terminal socket's frames: the first byte of each says what it is. */
const OP_DATA = 0x00;
const OP_RESIZE = 0x01;
const OP_EXIT = 0x03;
/** Unread output frames before the socket stops reading: a slow reader slows the program, not fills memory. */
const PAUSE_AT_FRAMES = 1024;

export type TerminalCreateOptions = CallOptions & {
  /** A shell line, run through `bash -lc`. Without `command` or `argv` the terminal runs a login shell. */
  command?: string;
  /** The program and its arguments, run directly. */
  argv?: string[];
  /** Absolute. Defaults to the user's home. */
  cwd?: string;
  env?: Record<string, string>;
  /** Default 80. */
  cols?: number;
  /** Default 24. */
  rows?: number;
};

/**
 * An open socket to a terminal: `send` input, `resize` it, iterate its output bytes. Iterating ends when the program
 * exits, with its code in `exitCode`, or after `close()`. A socket dropped before that throws `KelnConnectionError`;
 * the program may still run, and `terminal.attach()` opens a new socket. An aborted signal ends it with its reason.
 */
export class TerminalSocket implements AsyncIterable<Uint8Array> {
  /** The program's exit code, once the socket has ended, if the API sent one. */
  exitCode: number | undefined;
  readonly #api: Api;
  readonly #socket: WebSocket;
  readonly #output: Uint8Array[] = [];
  #wake: (() => void) | undefined;
  #ended = false;
  #closing = false;
  #failure: unknown;
  readonly #opened = Promise.withResolvers<void>();
  readonly #closed = Promise.withResolvers<void>();

  /** Every listener goes on before the socket connects: a first frame can arrive with the upgrade's answer. */
  private constructor(api: Api, socket: WebSocket, signal: AbortSignal | undefined) {
    this.#api = api;
    this.#socket = socket;
    this.#opened.promise.catch(() => {});
    socket.binaryType = 'nodebuffer';
    const onAbort = (): void => {
      this.#failure = signal?.reason;
      this.#output.length = 0;
      this.#opened.reject(signal?.reason);
      socket.terminate();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('open', () => this.#opened.resolve());
    socket.on('unexpected-response', (_request, response) => this.#refused(response));
    socket.on('error', (error: Error) => this.#fail(error));
    socket.on('message', (data: Buffer, isBinary: boolean) => this.#frame(data, isBinary));
    socket.on('close', (code: number, reason: Buffer) => {
      signal?.removeEventListener('abort', onAbort);
      this.#ended = true;
      // The service closes with `exit:<code>` after the exit frame, and the close alone can carry it.
      const exit = /^exit:(-?\d+)$/.exec(reason.toString('utf8'));
      if (exit !== null) this.exitCode ??= Number(exit[1]);
      if (code !== 1000 && this.exitCode === undefined && !this.#closing) this.#fail(`the socket closed with code ${code}`);
      this.#opened.reject(this.#failure);
      this.#closed.resolve();
      this.#wake?.();
    });
  }

  /** Attaches, with the retries a read gets. Used by `terminal.attach()`. */
  static async open(api: Api, path: string, signal: AbortSignal | undefined): Promise<TerminalSocket> {
    return await api.retrying(true, signal, async () => {
      signal?.throwIfAborted();
      const socket = new TerminalSocket(api, api.webSocket(path), signal);
      await socket.#opened.promise;
      return socket;
    });
  }

  /** A refused upgrade: the API's answer, read whole, with its headers. */
  #refused(response: IncomingMessage): void {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('end', () => {
      const text = this.#api.redact(Buffer.concat(chunks).toString('utf8'));
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        for (const one of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, one);
      }
      const retryAfter = response.headers['retry-after'];
      this.#failure = apiError(response.statusCode, text, Array.isArray(retryAfter) ? retryAfter[0] : retryAfter, headers);
      this.#opened.reject(this.#failure);
      this.#socket.terminate();
    });
    response.on('error', (error: Error) => {
      this.#fail(error);
      this.#socket.terminate();
    });
  }

  #fail(cause: unknown): void {
    this.#failure ??= this.#api.connectionError(cause);
    this.#opened.reject(this.#failure);
  }

  #frame(data: Buffer, isBinary: boolean): void {
    if (!isBinary) return; // text frames and unknown opcodes are not part of the protocol
    if (data[0] === OP_DATA && data.length > 1) {
      this.#output.push(new Uint8Array(data.subarray(1)));
      if (this.#output.length >= PAUSE_AT_FRAMES) this.#socket.pause();
      this.#wake?.();
    } else if (data[0] === OP_EXIT && data.length >= 5) {
      this.exitCode = data.readInt32BE(1);
      void this.close(); // the last frame. The server closes next; a late frame is still read until it does
    }
  }

  #write(frame: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#socket.send(frame, { binary: true }, (error) => {
        if (error === undefined || error === null) resolve();
        else reject(this.#api.connectionError(error));
      });
    });
  }

  /** Sends input to the program. */
  async send(data: Uint8Array | string): Promise<void> {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const frame = new Uint8Array(bytes.length + 1);
    frame[0] = OP_DATA;
    frame.set(bytes, 1);
    await this.#write(frame);
  }

  /** Resizes the terminal. */
  async resize(cols: number, rows: number): Promise<void> {
    const frame = Buffer.alloc(5);
    frame[0] = OP_RESIZE;
    frame.writeUInt16BE(cols, 1);
    frame.writeUInt16BE(rows, 3);
    await this.#write(frame);
  }

  /** Closes the socket. The program keeps running; `terminal.kill()` ends it. */
  async close(): Promise<void> {
    this.#closing = true;
    this.#socket.resume(); // a paused socket would never read the close it is waiting for
    this.#socket.close();
    await this.#closed.promise;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    while (true) {
      const chunk = this.#output.shift();
      if (chunk !== undefined) {
        if (this.#output.length === 0) this.#socket.resume();
        yield chunk;
      } else if (this.#ended) {
        if (this.#failure !== undefined) throw this.#failure;
        return;
      } else {
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    }
  }
}

/** One terminal. Its fields are the API's, as of the last answer. */
export class Terminal {
  id!: string;
  object!: string;
  sandboxId!: string;
  state!: TerminalState;
  cols!: number;
  rows!: number;
  exitCode!: number | null;
  createdAt!: number;
  endedAt!: number | null;
  /** The object as the API sent it. */
  raw!: TerminalData;
  readonly #api: Api;

  /** Made by `sandbox.terminals`. */
  constructor(api: Api, data: TerminalData) {
    this.#api = api;
    this.#apply(data);
  }

  #apply(data: TerminalData): this {
    this.raw = data;
    this.id = data.id;
    this.object = data.object;
    this.sandboxId = data.sandbox_id;
    this.state = data.state;
    this.cols = data.cols;
    this.rows = data.rows;
    this.exitCode = data.exit_code ?? null;
    this.createdAt = data.created_at;
    this.endedAt = data.ended_at ?? null;
    return this;
  }

  get #path(): string {
    return `${sandboxPath(this.sandboxId)}/terminals/${encodeURIComponent(this.id)}`;
  }

  /**
   * Opens a socket to the terminal. A terminal can be attached again after a disconnect; a socket receives the
   * output written while it is attached. The signal stays with the socket: aborting it later ends the socket.
   */
  async attach(options: CallOptions = {}): Promise<TerminalSocket> {
    return await TerminalSocket.open(this.#api, `${this.#path}/ws`, options.signal);
  }

  /** Reads the terminal again and updates this object. */
  async refresh(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<TerminalData>('GET', this.#path, options));
  }

  /** Resizes the terminal, the same as a resize frame on a socket. */
  async resize(cols: number, rows: number, options: CallOptions = {}): Promise<this> {
    const path = `${this.#path}/resize`;
    return this.#apply(await this.#api.json<TerminalData>('POST', path, { ...options, json: { cols, rows } }));
  }

  /** Ends the terminal's program. Ending an exited terminal changes nothing. */
  async kill(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<TerminalData>('DELETE', this.#path, options));
  }
}

/** The terminals of one sandbox: `sandbox.terminals`. */
export class Terminals {
  readonly #api: Api;
  readonly #path: string;

  /** Made by `Sandbox`. */
  constructor(api: Api, sandboxId: string) {
    this.#api = api;
    this.#path = `${sandboxPath(sandboxId)}/terminals`;
  }

  /** Starts a program on a pseudo-terminal. Attach to it with `terminal.attach()`. */
  async create(options: TerminalCreateOptions = {}): Promise<Terminal> {
    const { signal, ...json } = options;
    return new Terminal(this.#api, await this.#api.json<TerminalData>('POST', this.#path, { json, signal }));
  }

  /** The sandbox's terminals, oldest first. */
  async list(options: CallOptions = {}): Promise<Terminal[]> {
    const page = await this.#api.json<ListData<TerminalData>>('GET', this.#path, options);
    return page.data.map((data) => new Terminal(this.#api, data));
  }

  async get(terminalId: string, options: CallOptions = {}): Promise<Terminal> {
    const path = `${this.#path}/${encodeURIComponent(terminalId)}`;
    return new Terminal(this.#api, await this.#api.json<TerminalData>('GET', path, options));
  }
}
