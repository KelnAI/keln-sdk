/**
 * A fake Keln Sandbox API for the unit tests: an HTTP server that answers every operation of the API in its
 * shapes, with commands as base64 Server-Sent Events with stable ids, `Last-Event-ID`, `Keln-Command-Id` and
 * `Idempotency-Key`, and terminals over a real local WebSocket speaking the published framing. Tests switch faults on.
 *
 * Commands do not run a shell: each is a small scripted program (see `builtinProgram`, or `fake.programs`).
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { posix } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

export const FAKE_KEY = 'test-key';

export type RecordedRequest = {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** `Date.now()` when it arrived. */
  at: number;
};

type StoredEvent = { id: number; event: string; data: string };

export type ProgramResult = number | { signal: number } | { oomKilled: true };

export type ProgramContext = {
  sandbox: FakeSandbox;
  /** Absent in a terminal. */
  command: FakeCommand | undefined;
  /** The shell line, or the argv joined. */
  line: string;
  cwd: string;
  env: Record<string, string>;
  user: string;
  stdout: (data: string | Uint8Array) => void;
  stderr: (data: string | Uint8Array) => void;
  /** Resolves when the program is killed. */
  killed: Promise<void>;
  /** Resolves with the first signal sent (`POST …/signal`), as a number. */
  signaled: Promise<number>;
  /** Input as it arrives (stdin, or a terminal's input frames), ending when stdin closes. */
  stdin: AsyncIterable<Uint8Array>;
};

export type Program = (ctx: ProgramContext) => Promise<ProgramResult>;

/** What happens to one connection of a command's event stream, after it has sent `afterEvents` events. */
export type StreamFault =
  /** The connection ends, once what was sent has had time to arrive: a drop on a real network. */
  | { kind: 'drop'; afterEvents: number }
  /**
   * The connection ends in the same instant as the last write. Node 24's fetch can then discard the bytes that came
   * with the close, so the client sees fewer events than were sent.
   */
  | { kind: 'drop-with-data'; afterEvents: number }
  /** Half of the next event goes out, then the connection ends. */
  | { kind: 'cut'; afterEvents: number }
  /** The connection stays open and silent. */
  | { kind: 'stall'; afterEvents: number }
  /** A `: ping`, then the connection ends. */
  | { kind: 'ping-drop'; afterEvents: number }
  /** An `error` event, with no `id`, ends the stream. */
  | { kind: 'error'; afterEvents: number; code: string; message?: string };

/** How long a `drop` waits after its last write before it ends the connection: enough for the bytes to arrive. */
const DROP_AFTER_MS = 20;

const SIGNALS: Record<string, number> = { HUP: 1, INT: 2, QUIT: 3, KILL: 9, USR1: 10, USR2: 12, TERM: 15, CONT: 18, STOP: 19, TSTP: 20 };

class Input {
  readonly #chunks: Uint8Array[] = [];
  #waiter: (() => void) | undefined;
  open: boolean;

  constructor(open: boolean) {
    this.open = open;
  }

  push(chunk: Uint8Array): void {
    this.#chunks.push(chunk);
    this.#waiter?.();
  }

  close(): void {
    this.open = false;
    this.#waiter?.();
  }

  async *iterate(): AsyncIterable<Uint8Array> {
    while (true) {
      const chunk = this.#chunks.shift();
      if (chunk !== undefined) {
        yield chunk;
        continue;
      }
      if (!this.open) return;
      await new Promise<void>((resolve) => {
        this.#waiter = resolve;
      });
      this.#waiter = undefined;
    }
  }
}

/** A running program: a command's or a terminal's. */
class Process {
  exited = false;
  exit: { exit_code: number | null; signal: number | null; oom_killed: boolean } | undefined;
  readonly startedAt = Math.floor(Date.now() / 1000);
  endedAt: number | null = null;
  readonly input: Input;
  readonly killed: Promise<void>;
  readonly signaled: Promise<number>;
  readonly signals: number[] = [];
  #kill!: () => void;
  #signal!: (n: number) => void;

  constructor(stdinOpen: boolean) {
    this.input = new Input(stdinOpen);
    this.killed = new Promise((resolve) => {
      this.#kill = resolve;
    });
    this.signaled = new Promise((resolve) => {
      this.#signal = resolve;
    });
  }

  kill(): void {
    this.#kill();
  }

  signal(n: number): void {
    this.signals.push(n);
    if (n === 9) this.#kill();
    this.#signal(n);
  }
}

export class FakeCommand extends Process {
  readonly id: string;
  readonly argv: string[];
  readonly background: boolean;
  readonly events: StoredEvent[] = [];
  readonly listeners = new Set<() => void>();
  /** Faults for this command's stream connections, used in order, one per connection. */
  readonly faults: StreamFault[] = [];
  /** POSTs that repeated this command's Idempotency-Key and got a replay. */
  replays = 0;
  #counter = 0;

  constructor(id: string, argv: string[], stdin: boolean, background: boolean) {
    super(stdin);
    this.id = id;
    this.argv = argv;
    this.background = background;
  }

  emit(event: string, data: unknown): void {
    this.events.push({ id: ++this.#counter, event, data: JSON.stringify(data) });
    for (const listener of [...this.listeners]) listener();
  }

  toJson(sandboxId: string): Record<string, unknown> {
    return {
      id: this.id,
      object: 'command',
      sandbox_id: sandboxId,
      state: this.exited ? 'exited' : 'running',
      argv: this.argv,
      exit_code: this.exit?.exit_code ?? null,
      signal: this.exit?.signal ?? null,
      oom_killed: this.exit?.oom_killed ?? false,
      stdin: this.input.open,
      started_at: this.startedAt,
      ended_at: this.endedAt,
    };
  }
}

export class FakeTerminal extends Process {
  readonly id: string;
  readonly argv: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  cols: number;
  rows: number;
  socket: WebSocket | undefined;
  /** Resize frames received, as `[cols, rows]`. */
  readonly resizes: [number, number][] = [];
  /** Text frames and unknown opcodes received. */
  ignored = 0;
  started = false;
  attaches = 0;

  constructor(id: string, argv: string[], cwd: string, env: Record<string, string>, cols: number, rows: number) {
    super(true);
    this.id = id;
    this.argv = argv;
    this.cwd = cwd;
    this.env = env;
    this.cols = cols;
    this.rows = rows;
  }

  toJson(sandboxId: string): Record<string, unknown> {
    return {
      id: this.id,
      object: 'terminal',
      sandbox_id: sandboxId,
      state: this.exited ? 'exited' : 'running',
      cols: this.cols,
      rows: this.rows,
      exit_code: this.exit?.exit_code ?? null,
      created_at: this.startedAt,
      ended_at: this.endedAt,
    };
  }
}

export class FakeSandbox {
  readonly id: string;
  state: string;
  template: string;
  /** The image it started from. */
  image: string | null = null;
  cpu: number;
  memoryMb: number;
  readonly createdAt = Math.floor(Date.now() / 1000);
  startedAt: number | null = null;
  expiresAt: number;
  endedAt: number | null = null;
  pausedAt: number | null = null;
  endReason: string | null = null;
  metadata: Record<string, string>;
  env: Record<string, string>;
  network: { internet: boolean; allow: string[]; deny: string[] };
  ports: { port: number; public: boolean; url: string }[] = [];
  portToken: string | null = null;
  /** GETs left before a starting sandbox reaches `startTo`. */
  pollsUntilSettled = 0;
  startTo: { state: string; endReason?: string } = { state: 'running' };
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>(['/', '/home', '/home/user', '/root', '/tmp']);
  readonly commands = new Map<string, FakeCommand>();
  readonly terminals = new Map<string, FakeTerminal>();
  /** Added to the object's JSON: a field newer than the SDK. */
  extraFields: Record<string, unknown> = {};

  constructor(id: string, body: Record<string, unknown>) {
    this.id = id;
    this.state = 'running';
    this.template = typeof body.template === 'string' ? body.template : 'base';
    this.cpu = typeof body.cpu === 'number' ? body.cpu : 1;
    this.memoryMb = typeof body.memory_mb === 'number' ? body.memory_mb : 1024;
    this.expiresAt = this.createdAt + (typeof body.timeout_s === 'number' ? body.timeout_s : 300);
    this.metadata = { ...((body.metadata as Record<string, string> | undefined) ?? {}) };
    this.env = { ...((body.env as Record<string, string> | undefined) ?? {}) };
    const network = (body.network ?? {}) as { internet?: boolean; allow?: string[]; deny?: string[] };
    this.network = { internet: network.internet ?? true, allow: network.allow ?? [], deny: network.deny ?? [] };
  }

  isDir(path: string): boolean {
    return this.dirs.has(normalize(path));
  }

  addDirs(path: string): void {
    let dir = normalize(path);
    while (!this.dirs.has(dir)) {
      this.dirs.add(dir);
      dir = posix.dirname(dir);
    }
  }

  /** Starts with an image's files, its template, and its size where the create named none. */
  startFrom(image: FakeImage, body: Record<string, unknown>): void {
    this.image = image.id;
    this.template = image.template;
    if (typeof body.cpu !== 'number') this.cpu = image.cpu;
    if (typeof body.memory_mb !== 'number') this.memoryMb = image.memoryMb;
    for (const [path, file] of image.files) this.files.set(path, file);
    for (const dir of image.dirs) this.dirs.add(dir);
  }

  toJson(): Record<string, unknown> {
    return {
      id: this.id,
      object: 'sandbox',
      state: this.state,
      template: this.template,
      image: this.image,
      cpu: this.cpu,
      memory_mb: this.memoryMb,
      disk_mb: 10240,
      created_at: this.createdAt,
      started_at: this.startedAt,
      expires_at: this.expiresAt,
      ended_at: this.endedAt,
      paused_at: this.pausedAt,
      end_reason: this.endReason,
      metadata: this.metadata,
      network: this.network,
      ports: this.ports,
      port_token: this.portToken,
      ...this.extraFields,
    };
  }
}

/** What the next snapshot's image does: `creating` in the answer, then `to` (default `ready`) after this many GETs of it. */
export type NextImage = { polls: number; to?: { state: string; error?: { code: string; message: string } } };

/** What a saved image's storage starts at, before the files written into the sandbox. */
const IMAGE_BASE_BYTES = 1_073_741_824;

export class FakeImage {
  readonly id: string;
  state = 'creating';
  readonly sandboxId: string;
  readonly template: string;
  readonly cpu: number;
  readonly memoryMb: number;
  readonly createdAt = Math.floor(Date.now() / 1000);
  readyAt: number | null = null;
  sizeBytes: number | null = null;
  error: { code: string; message: string } | null = null;
  readonly metadata: Record<string, string>;
  /** The sandbox's files and directories when it was saved. */
  readonly files: Map<string, Uint8Array>;
  readonly dirs: Set<string>;
  /** GETs left before a creating image reaches `settleTo`. */
  pollsUntilSettled = 0;
  settleTo: NonNullable<NextImage['to']> = { state: 'ready' };
  /** Added to the object's JSON: a field newer than the SDK. */
  extraFields: Record<string, unknown> = {};

  constructor(id: string, sandbox: FakeSandbox, metadata: Record<string, string>) {
    this.id = id;
    this.sandboxId = sandbox.id;
    this.template = sandbox.template;
    this.cpu = sandbox.cpu;
    this.memoryMb = sandbox.memoryMb;
    this.metadata = { ...metadata };
    this.files = new Map(sandbox.files);
    this.dirs = new Set(sandbox.dirs);
  }

  /** Leaves `creating` for `settleTo`. */
  settle(): void {
    this.state = this.settleTo.state;
    this.error = this.settleTo.error ?? null;
    if (this.state === 'ready') {
      this.readyAt = Math.floor(Date.now() / 1000);
      this.sizeBytes = [...this.files.values()].reduce((sum, file) => sum + file.length, IMAGE_BASE_BYTES);
    }
  }

  toJson(): Record<string, unknown> {
    return {
      id: this.id,
      object: 'image',
      state: this.state,
      sandbox_id: this.sandboxId,
      template: this.template,
      cpu: this.cpu,
      memory_mb: this.memoryMb,
      disk_mb: 10240,
      size_bytes: this.sizeBytes,
      created_at: this.createdAt,
      ready_at: this.readyAt,
      error: this.error,
      metadata: this.metadata,
      ...this.extraFields,
    };
  }
}

function normalize(path: string): string {
  const p = posix.normalize(path);
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
}

function newId(prefix: string): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (const byte of randomBytes(20)) out += alphabet[byte % alphabet.length];
  return `${prefix}_${out}`;
}

const ERROR_TYPES: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'payment_required_error',
  403: 'permission_error',
  404: 'not_found_error',
  409: 'conflict_error',
  429: 'rate_limit_error',
  502: 'api_error',
  503: 'unavailable_error',
};

export function errorBody(status: number, code: string, message: string, param: string | null = null): string {
  return JSON.stringify({ error: { type: ERROR_TYPES[status] ?? 'api_error', code, message, param } });
}

type Injected = { method: string; path: RegExp; status: number; body: string; headers?: Record<string, string>; remaining: number };
type Send = (status: number, payload: unknown) => void;
type Fail = (status: number, code: string, message: string, param?: string | null) => void;

/** `{…}` of a create, a resume, or a later start: `running`, or `starting` for N polls, then `to`. */
export type NextStart = { state: 'running' } | { state: 'starting'; polls: number; to?: { state: string; endReason?: string } };

export class FakeKeln {
  readonly requests: RecordedRequest[] = [];
  readonly sandboxes = new Map<string, FakeSandbox>();
  /** The next create answers 202 with the sandbox starting, settling after this many GETs. */
  nextCreate: NextStart = { state: 'running' };
  /** The next resume does the same. */
  nextResume: NextStart = { state: 'running' };
  /** Exact shell line (or joined argv) → program, ahead of the built-in ones. */
  readonly programs = new Map<string, Program>();
  /** Answers the next N matching requests with this status and body instead of handling them. */
  readonly injected: Injected[] = [];
  /** The next N creates make the sandbox, then hang up instead of answering (a lost response). */
  loseCreateResponses = 0;
  /** Commands (by exact line) whose next N POSTs hang up before answering (the first one starts the command). */
  readonly loseCommandResponses = new Map<string, number>();
  /** Faults for the next command started (by its exact line), moved onto that command when it starts. */
  readonly commandFaults = new Map<string, StreamFault[]>();
  /** Send `Keln-Command-Id` on command streams. */
  sendCommandIdHeader = true;
  /** Send a terminal's exit frame before the close that names the code (off: only the close carries it). */
  terminalExitFrame = true;
  /** Close a terminal's socket after its exit frame (off: the frame comes and the socket stays open). */
  terminalCloseAfterExit = true;
  /** A file read sends its first half, then neither more nor an end. */
  hangFileBodies = false;
  /** Templates `GET /v1/sandbox-templates` answers. */
  readonly templates = [{ object: 'sandbox_template', name: 'base', cpu: 1, memory_mb: 1024, disk_mb: 10240 }];
  /** Images by id, oldest first. A deleted image leaves the map. */
  readonly images = new Map<string, FakeImage>();
  /** The next snapshot's image: `creating`, then `ready` at its first GET unless this says otherwise. */
  nextImage: NextImage = { polls: 1 };
  /** Images that are `creating` or `ready` a workspace may hold (`429 image_limit`). */
  imageLimit = 20;
  /** The next N snapshots save the image, then hang up instead of answering (a lost response). */
  loseSnapshotResponses = 0;
  readonly #idempotency = new Map<string, { body: string; response: string; sandbox: FakeSandbox }>();
  readonly #commandKeys = new Map<string, { body: string; command: FakeCommand }>();
  readonly #imageKeys = new Map<string, { body: string; image: FakeImage }>();
  readonly #server: http.Server;
  readonly #wss = new WebSocketServer({ noServer: true });
  url = '';

  constructor() {
    this.#server = http.createServer((req, res) => {
      void this.#handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(errorBody(502, 'backend_error', `fake failed: ${String(error)}`));
        } else {
          res.destroy();
        }
      });
    });
    this.#server.on('upgrade', (req, socket, head) => this.#upgrade(req, socket, head));
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  inject(method: string, path: RegExp, status: number, body: string, times = 1, headers?: Record<string, string>): void {
    this.injected.push({ method, path, status, body, remaining: times, ...(headers ? { headers } : {}) });
  }

  /** A sandbox made directly, as if created earlier. */
  addSandbox(body: Record<string, unknown> = {}, state = 'running'): FakeSandbox {
    const sandbox = new FakeSandbox(newId('sbx'), body);
    sandbox.state = state;
    if (state === 'running') sandbox.startedAt = sandbox.createdAt;
    this.sandboxes.set(sandbox.id, sandbox);
    return sandbox;
  }

  only(): FakeSandbox {
    const all = [...this.sandboxes.values()];
    if (all.length !== 1) throw new Error(`expected one sandbox, found ${all.length}`);
    return all[0] as FakeSandbox;
  }

  /** An image of `sandbox` made directly, as if saved earlier: `ready`, unless `state` says otherwise. */
  addImage(sandbox: FakeSandbox, state = 'ready', metadata: Record<string, string> = {}): FakeImage {
    const image = new FakeImage(newId('img'), sandbox, metadata);
    if (state === 'ready') image.settle();
    else image.state = state;
    this.images.set(image.id, image);
    return image;
  }

  onlyImage(): FakeImage {
    const all = [...this.images.values()];
    if (all.length !== 1) throw new Error(`expected one image, found ${all.length}`);
    return all[0] as FakeImage;
  }

  requestsTo(method: string, path: RegExp): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && path.test(r.path));
  }

  /** The bodies of every command started, parsed. */
  commandBodies(): Record<string, unknown>[] {
    return this.requestsTo('POST', /\/commands$/).map((r) => JSON.parse(r.body.toString('utf8') || '{}') as Record<string, unknown>);
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://fake');
    const method = req.method ?? 'GET';
    this.requests.push({ method, path: url.pathname, query: url.searchParams, headers: req.headers, body, at: Date.now() });
    const send: Send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    };
    const fail: Fail = (status, code, message, param = null) => send(status, errorBody(status, code, message, param));
    const injected = this.injected.find((i) => i.method === method && i.path.test(url.pathname) && i.remaining > 0);
    if (injected) {
      injected.remaining -= 1;
      res.writeHead(injected.status, { 'content-type': 'application/json', ...injected.headers });
      res.end(injected.body);
      return;
    }
    if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) return fail(401, 'invalid_api_key', 'The API key is not valid.');
    if (url.pathname === '/v1/sandbox-templates' && method === 'GET') {
      return send(200, { object: 'list', data: this.templates });
    }
    const parts = url.pathname.split('/').filter(Boolean); // v1, sandboxes, id, ...
    if (parts[0] === 'v1' && parts[1] === 'images') return this.#images(parts, method, url.searchParams, send, fail);
    if (parts[0] !== 'v1' || parts[1] !== 'sandboxes') return fail(404, 'route_not_found', 'No such route.');
    if (parts.length === 2) {
      if (method === 'POST') return this.#create(req, res, body, send, fail);
      if (method === 'GET') return this.#list(url.searchParams, send, fail);
      return fail(404, 'route_not_found', 'No such route.');
    }
    const sandbox = this.sandboxes.get(parts[2] ?? '');
    if (sandbox === undefined) return fail(404, 'sandbox_not_found', 'No such sandbox.');
    if (parts.length === 3) {
      if (method === 'GET') {
        if (sandbox.state === 'starting') {
          if (sandbox.pollsUntilSettled <= 1) {
            sandbox.state = sandbox.startTo.state;
            if (sandbox.startTo.endReason) sandbox.endReason = sandbox.startTo.endReason;
            if (sandbox.state === 'running') sandbox.startedAt ??= Math.floor(Date.now() / 1000);
          } else {
            sandbox.pollsUntilSettled -= 1;
          }
        }
        return send(200, sandbox.toJson());
      }
      if (method === 'DELETE') {
        if (sandbox.state !== 'stopped') {
          sandbox.state = 'stopped';
          sandbox.endReason = 'deleted';
          sandbox.endedAt = Math.floor(Date.now() / 1000);
          for (const command of sandbox.commands.values()) command.kill();
          for (const terminal of sandbox.terminals.values()) terminal.kill();
        }
        return send(200, sandbox.toJson());
      }
      if (method === 'PATCH') return this.#patch(sandbox, body, send, fail);
      return fail(404, 'route_not_found', 'No such route.');
    }
    if (sandbox.state === 'stopped') return fail(409, 'sandbox_not_running', 'The sandbox is stopped.');
    if (parts.length === 4 && parts[3] === 'snapshot' && method === 'POST') return this.#snapshot(sandbox, req, res, body, send, fail);
    if (parts[3] === 'resume' && method === 'POST') return this.#resume(sandbox, body, send);
    if (parts[3] === 'pause' && method === 'POST') {
      if (sandbox.state === 'running') {
        sandbox.state = 'paused';
        sandbox.pausedAt = Math.floor(Date.now() / 1000);
      }
      return send(200, sandbox.toJson());
    }
    if (sandbox.state === 'paused') return fail(409, 'sandbox_paused', 'The sandbox is paused. Resume it first.');
    if (parts[3] === 'timeout' && method === 'POST') {
      const timeout = (JSON.parse(body.toString('utf8') || '{}') as { timeout_s?: number }).timeout_s;
      if (typeof timeout !== 'number') return fail(400, 'invalid_parameter', '`timeout_s` is required.', 'timeout_s');
      sandbox.expiresAt = Math.floor(Date.now() / 1000) + timeout;
      return send(200, sandbox.toJson());
    }
    if (parts[3] === 'commands') return this.#commands(sandbox, parts, method, req, res, body, send, fail);
    if (parts[3] === 'terminals') return this.#terminals(sandbox, parts, method, body, send, fail);
    if (parts[3] === 'files') return this.#files(sandbox, parts, method, url, body, res, send, fail);
    return fail(404, 'route_not_found', 'No such route.');
  }

  #create(req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer, send: Send, fail: Fail): void {
    const text = raw.toString('utf8');
    const key = req.headers['idempotency-key'];
    if (typeof key === 'string') {
      const seen = this.#idempotency.get(key);
      if (seen !== undefined) {
        if (seen.body !== text) return fail(409, 'idempotency_key_reused', 'This key was used with another body.');
        return send(seen.sandbox.startedAt === null ? 202 : 201, seen.sandbox.toJson());
      }
    }
    const body = (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;
    if (body.template !== undefined && body.template !== 'base') {
      return fail(400, 'unknown_template', `No template ${String(body.template)}.`, 'template');
    }
    const image = body.image === undefined ? undefined : this.images.get(String(body.image));
    if (body.image !== undefined && image === undefined) return fail(404, 'image_not_found', 'No such image.', 'image');
    if (image !== undefined && image.state !== 'ready') {
      return fail(409, 'image_not_ready', `The image is ${image.state}, not ready.`, 'image');
    }
    const sandbox = new FakeSandbox(newId('sbx'), body);
    if (image !== undefined) sandbox.startFrom(image, body);
    let status = 201;
    if (this.nextCreate.state === 'starting') {
      sandbox.state = 'starting';
      sandbox.pollsUntilSettled = this.nextCreate.polls;
      sandbox.startTo = this.nextCreate.to ?? { state: 'running' };
      status = 202;
      this.nextCreate = { state: 'running' };
    } else {
      sandbox.startedAt = sandbox.createdAt;
    }
    this.sandboxes.set(sandbox.id, sandbox);
    const response = JSON.stringify(sandbox.toJson());
    if (typeof key === 'string') this.#idempotency.set(key, { body: text, response, sandbox });
    if (this.loseCreateResponses > 0) {
      this.loseCreateResponses -= 1;
      res.socket?.destroy();
      return;
    }
    send(status, response);
  }

  #list(query: URLSearchParams, send: Send, fail: Fail): void {
    const states = (query.get('state') ?? 'starting,running,paused').split(',');
    const metadata: [string, string][] = [];
    for (const [k, v] of query) {
      const m = /^metadata\[(.*)\]$/.exec(k);
      if (m) metadata.push([m[1] as string, v]);
    }
    const limit = Number(query.get('limit') ?? '20');
    if (!(limit >= 1 && limit <= 100)) return fail(400, 'invalid_parameter', '`limit` is 1 to 100.', 'limit');
    const start = Number(query.get('after') ?? '0');
    const data = [...this.sandboxes.values()]
      .reverse()
      .filter((s) => states.includes(s.state))
      .filter((s) => metadata.every(([k, v]) => s.metadata[k] === v));
    const end = start + limit;
    send(200, {
      object: 'list',
      data: data.slice(start, end).map((s) => s.toJson()),
      has_more: end < data.length,
      next_cursor: end < data.length ? String(end) : null,
    });
  }

  #snapshot(sandbox: FakeSandbox, req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer, send: Send, fail: Fail): void {
    if (sandbox.state === 'paused') return fail(409, 'sandbox_not_running', 'A paused sandbox cannot be saved. Resume it first.');
    const text = raw.toString('utf8');
    const key = req.headers['idempotency-key'];
    const keyId = typeof key === 'string' ? `${sandbox.id} ${key}` : undefined;
    const seen = keyId === undefined ? undefined : this.#imageKeys.get(keyId);
    if (seen !== undefined) {
      if (seen.body !== text) return fail(409, 'idempotency_key_reused', 'This key was used with another body.');
      return send(202, seen.image.toJson());
    }
    const body = (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;
    for (const field of Object.keys(body)) {
      if (field !== 'metadata') return fail(400, 'invalid_parameter', `Unknown field \`${field}\`.`, field);
    }
    const images = [...this.images.values()];
    if (images.some((i) => i.sandboxId === sandbox.id && i.state === 'creating')) {
      return fail(409, 'snapshot_in_progress', 'This sandbox is being saved already.');
    }
    if (images.filter((i) => i.state === 'creating' || i.state === 'ready').length >= this.imageLimit) {
      return fail(429, 'image_limit', `A workspace holds at most ${this.imageLimit} images. Delete one to make room.`);
    }
    const image = new FakeImage(newId('img'), sandbox, (body.metadata as Record<string, string> | undefined) ?? {});
    image.pollsUntilSettled = this.nextImage.polls;
    image.settleTo = this.nextImage.to ?? { state: 'ready' };
    this.nextImage = { polls: 1 };
    this.images.set(image.id, image);
    if (keyId !== undefined) this.#imageKeys.set(keyId, { body: text, image });
    if (this.loseSnapshotResponses > 0) {
      this.loseSnapshotResponses -= 1;
      res.socket?.destroy();
      return;
    }
    send(202, image.toJson());
  }

  #images(parts: string[], method: string, query: URLSearchParams, send: Send, fail: Fail): void {
    if (parts.length === 2) {
      if (method !== 'GET') return fail(404, 'route_not_found', 'No such route.');
      const states = (query.get('state') ?? 'creating,ready,failed').split(',');
      const limit = Number(query.get('limit') ?? '20');
      if (!(limit >= 1 && limit <= 100)) return fail(400, 'invalid_parameter', '`limit` is 1 to 100.', 'limit');
      const start = Number(query.get('after') ?? '0');
      const data = [...this.images.values()].reverse().filter((i) => states.includes(i.state));
      const end = start + limit;
      return send(200, {
        object: 'list',
        data: data.slice(start, end).map((i) => i.toJson()),
        has_more: end < data.length,
        next_cursor: end < data.length ? String(end) : null,
      });
    }
    if (parts.length !== 3) return fail(404, 'route_not_found', 'No such route.');
    const image = this.images.get(parts[2] ?? '');
    if (image === undefined) return fail(404, 'image_not_found', 'No such image.');
    if (method === 'GET') {
      if (image.state === 'creating') {
        if (image.pollsUntilSettled <= 1) image.settle();
        else image.pollsUntilSettled -= 1;
      }
      return send(200, image.toJson());
    }
    if (method === 'DELETE') {
      // The answer is the last time the image shows; after it, the image is a 404.
      image.state = 'deleted';
      this.images.delete(image.id);
      return send(200, image.toJson());
    }
    return fail(404, 'route_not_found', 'No such route.');
  }

  #resume(sandbox: FakeSandbox, raw: Buffer, send: Send): void {
    if (sandbox.state !== 'paused') return send(200, sandbox.toJson());
    const timeout = (JSON.parse(raw.toString('utf8') || '{}') as { timeout_s?: number }).timeout_s;
    if (timeout !== undefined) sandbox.expiresAt = Math.max(sandbox.expiresAt, Math.floor(Date.now() / 1000) + timeout);
    sandbox.pausedAt = null;
    if (this.nextResume.state === 'starting') {
      sandbox.state = 'starting';
      sandbox.pollsUntilSettled = this.nextResume.polls;
      sandbox.startTo = this.nextResume.to ?? { state: 'running' };
      this.nextResume = { state: 'running' };
      return send(202, sandbox.toJson());
    }
    sandbox.state = 'running';
    send(200, sandbox.toJson());
  }

  #patch(sandbox: FakeSandbox, raw: Buffer, send: Send, fail: Fail): void {
    if (sandbox.state === 'stopped') return fail(409, 'sandbox_not_running', 'The sandbox is stopped.');
    const body = JSON.parse(raw.toString('utf8') || '{}') as {
      network?: { internet?: boolean; allow?: string[]; deny?: string[] };
      ports?: { port: number; public?: boolean }[];
    };
    if (body.network === undefined && body.ports === undefined) {
      return fail(400, 'invalid_parameter', 'Send `network`, `ports`, or both.', 'network');
    }
    if (body.network !== undefined) {
      sandbox.network = { internet: body.network.internet ?? true, allow: body.network.allow ?? [], deny: body.network.deny ?? [] };
    }
    if (body.ports !== undefined) {
      sandbox.ports = body.ports.map((p) => ({
        port: p.port,
        public: p.public ?? false,
        url: `https://${p.port}-${sandbox.id.slice(4)}.preview.test`,
      }));
      sandbox.portToken ??= `ptok_${randomBytes(8).toString('hex')}`;
    }
    send(200, sandbox.toJson());
  }

  /** Runs a program for a command or a terminal, reporting output through `out` and the end through `finish`. */
  #run(
    sandbox: FakeSandbox,
    process: Process,
    command: FakeCommand | undefined,
    line: string,
    user: string,
    cwd: string,
    env: Record<string, string>,
    out: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => void,
    finish: (result: ProgramResult) => void,
  ): void {
    const encoder = new TextEncoder();
    const ctx: ProgramContext = {
      sandbox,
      command,
      line,
      cwd,
      env,
      user,
      stdout: (data) => out('stdout', typeof data === 'string' ? encoder.encode(data) : data),
      stderr: (data) => out('stderr', typeof data === 'string' ? encoder.encode(data) : data),
      killed: process.killed,
      signaled: process.signaled,
      stdin: process.input.iterate(),
    };
    const program = this.programs.get(line) ?? builtinProgram(line);
    void process.killed.then(() => finish({ signal: 9 }));
    void Promise.resolve()
      .then(() => program(ctx))
      .then(finish, (error: unknown) => {
        ctx.stderr(`fake program failed: ${String(error)}\n`);
        finish(1);
      });
  }

  #loseAnswer(line: string, res: http.ServerResponse): boolean {
    const left = this.loseCommandResponses.get(line) ?? 0;
    if (left <= 0) return false;
    this.loseCommandResponses.set(line, left - 1);
    res.socket?.destroy(); // the answer never leaves
    return true;
  }

  #commands(
    sandbox: FakeSandbox,
    parts: string[],
    method: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    raw: Buffer,
    send: Send,
    fail: Fail,
  ): void {
    if (parts.length === 4 && method === 'GET') {
      return send(200, { object: 'list', data: [...sandbox.commands.values()].reverse().map((c) => c.toJson(sandbox.id)) });
    }
    if (parts.length === 4 && method === 'POST') {
      const key = req.headers['idempotency-key'];
      const keyId = typeof key === 'string' ? `${sandbox.id} ${key}` : undefined;
      if (keyId !== undefined) {
        const seen = this.#commandKeys.get(keyId);
        if (seen !== undefined) {
          if (seen.body !== raw.toString('utf8')) return fail(409, 'idempotency_key_reused', 'This key was used with another body.');
          seen.command.replays += 1;
          if (this.#loseAnswer(lineOf(seen.command.argv), res)) return;
          if (seen.command.background) return send(201, seen.command.toJson(sandbox.id));
          const last = req.headers['last-event-id'];
          return this.#stream(res, seen.command, typeof last === 'string' ? Number(last) : undefined);
        }
      }
      const body = JSON.parse(raw.toString('utf8') || '{}') as {
        command?: string;
        argv?: string[];
        cwd?: string;
        env?: Record<string, string>;
        user?: string;
        stdin?: boolean;
        background?: boolean;
      };
      if ((body.command === undefined) === (body.argv === undefined)) {
        return fail(400, 'invalid_parameter', 'Send `command` or `argv`, exactly one.', 'command');
      }
      const argv = body.argv ?? ['bash', '-lc', body.command as string];
      const line = lineOf(argv);
      const user = body.user ?? 'user';
      const home = user === 'root' ? '/root' : '/home/user';
      if (body.cwd !== undefined && !sandbox.isDir(body.cwd)) {
        return fail(400, 'invalid_parameter', 'The working directory (cwd) does not exist or is not a directory.', 'cwd');
      }
      const command = new FakeCommand(newId('cmd'), argv, body.stdin === true, body.background === true);
      command.faults.push(...(this.commandFaults.get(line) ?? []));
      this.commandFaults.delete(line);
      sandbox.commands.set(command.id, command);
      command.emit('started', { command_id: command.id, pid: 1000 + sandbox.commands.size });
      const finish = (result: ProgramResult): void => {
        if (command.exited) return;
        command.exited = true;
        command.endedAt = Math.floor(Date.now() / 1000);
        command.input.open = false;
        command.exit =
          typeof result === 'number'
            ? { exit_code: result, signal: null, oom_killed: false }
            : 'signal' in result
              ? { exit_code: null, signal: result.signal, oom_killed: false }
              : { exit_code: null, signal: 9, oom_killed: true };
        command.emit('exit', command.exit);
      };
      const env = { HOME: home, ...sandbox.env, ...body.env };
      this.#run(sandbox, command, command, line, user, body.cwd ?? home, env, (stream, bytes) => {
        if (!command.exited) command.emit(stream, { data: Buffer.from(bytes).toString('base64'), ts: Date.now() });
      }, finish);
      if (keyId !== undefined) this.#commandKeys.set(keyId, { body: raw.toString('utf8'), command });
      if (this.#loseAnswer(line, res)) return;
      if (body.background === true) return send(201, command.toJson(sandbox.id));
      return this.#stream(res, command, undefined);
    }
    const command = sandbox.commands.get(parts[4] ?? '');
    if (command === undefined) return fail(404, 'command_not_found', 'No such command.');
    if (parts.length === 5 && method === 'GET') return send(200, command.toJson(sandbox.id));
    if (parts.length === 5 && method === 'DELETE') {
      command.kill();
      return send(200, command.toJson(sandbox.id));
    }
    if (parts.length === 6 && parts[5] === 'events' && method === 'GET') {
      const last = req.headers['last-event-id'];
      return this.#stream(res, command, typeof last === 'string' ? Number(last) : undefined);
    }
    if (parts.length === 6 && parts[5] === 'stdin' && method === 'POST') {
      if (command.exited) return fail(409, 'command_exited', 'The command has exited.');
      if (!command.input.open) return fail(409, 'stdin_not_open', "The command's stdin is not open.");
      command.input.push(new Uint8Array(raw));
      res.writeHead(204);
      res.end();
      return;
    }
    if (parts.length === 7 && parts[5] === 'stdin' && parts[6] === 'close' && method === 'POST') {
      command.input.close();
      res.writeHead(204);
      res.end();
      return;
    }
    if (parts.length === 6 && parts[5] === 'signal' && method === 'POST') {
      const signal = (JSON.parse(raw.toString('utf8') || '{}') as { signal?: string | number }).signal;
      const n = typeof signal === 'number' ? signal : SIGNALS[String(signal).replace(/^SIG/, '')];
      if (n === undefined) return fail(400, 'invalid_parameter', 'Unknown signal.', 'signal');
      if (!command.exited) command.signal(n);
      return send(200, command.toJson(sandbox.id));
    }
    return fail(404, 'route_not_found', 'No such route.');
  }

  #stream(res: http.ServerResponse, command: FakeCommand, afterId: number | undefined): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      ...(this.sendCommandIdHeader ? { 'keln-command-id': command.id } : {}),
    });
    res.flushHeaders();
    const fault = command.faults.shift();
    let index = afterId === undefined ? 0 : command.events.findIndex((e) => e.id === afterId) + 1;
    let sent = 0;
    let done = false;
    const finish = (how: 'end' | 'drop' | 'drop-now' | 'stall'): void => {
      done = true;
      command.listeners.delete(pump);
      if (how === 'end') res.end();
      if (how === 'drop-now') res.socket?.end();
      if (how === 'drop') setTimeout(() => res.socket?.end(), DROP_AFTER_MS);
    };
    const pump = (): void => {
      if (done) return;
      while (true) {
        if (fault !== undefined && sent >= fault.afterEvents) {
          if (fault.kind === 'error') {
            res.write(`event: error\ndata: ${errorBody(502, fault.code, fault.message ?? 'injected')}\n\n`);
            return finish('end');
          }
          if (fault.kind === 'ping-drop') res.write(': ping\n\n');
          if (fault.kind === 'cut') {
            const next = command.events[index];
            if (next === undefined) return; // wait for the event to cut
            res.write(`id: ${next.id}\nevent: ${next.event}\ndata: ${next.data.slice(0, 5)}`);
          }
          return finish(fault.kind === 'stall' ? 'stall' : fault.kind === 'drop-with-data' ? 'drop-now' : 'drop');
        }
        const event = command.events[index];
        if (event === undefined) return;
        index += 1;
        sent += 1;
        res.write(`id: ${event.id}\nevent: ${event.event}\ndata: ${event.data}\n\n`);
        if (event.event === 'exit') return finish('end');
      }
    };
    command.listeners.add(pump);
    res.on('close', () => command.listeners.delete(pump));
    pump();
  }

  #terminals(sandbox: FakeSandbox, parts: string[], method: string, raw: Buffer, send: Send, fail: Fail): void {
    if (parts.length === 4 && method === 'GET') {
      return send(200, { object: 'list', data: [...sandbox.terminals.values()].map((t) => t.toJson(sandbox.id)) });
    }
    if (parts.length === 4 && method === 'POST') {
      const body = JSON.parse(raw.toString('utf8') || '{}') as {
        command?: string;
        argv?: string[];
        cwd?: string;
        env?: Record<string, string>;
        cols?: number;
        rows?: number;
      };
      if (body.command !== undefined && body.argv !== undefined) {
        return fail(400, 'invalid_parameter', 'Send `command` or `argv`, not both.', 'command');
      }
      const argv = body.argv ?? (body.command !== undefined ? ['bash', '-lc', body.command] : ['bash', '-l']);
      if (body.cwd !== undefined && !sandbox.isDir(body.cwd)) {
        return fail(400, 'invalid_parameter', 'The working directory (cwd) does not exist or is not a directory.', 'cwd');
      }
      const env = { HOME: '/home/user', ...sandbox.env, ...body.env };
      const terminal = new FakeTerminal(newId('term'), argv, body.cwd ?? '/home/user', env, body.cols ?? 80, body.rows ?? 24);
      sandbox.terminals.set(terminal.id, terminal);
      return send(201, terminal.toJson(sandbox.id));
    }
    const terminal = sandbox.terminals.get(parts[4] ?? '');
    if (terminal === undefined) return fail(404, 'terminal_not_found', 'No such terminal.');
    if (parts.length === 5 && method === 'GET') return send(200, terminal.toJson(sandbox.id));
    if (parts.length === 5 && method === 'DELETE') {
      terminal.kill();
      return send(200, terminal.toJson(sandbox.id));
    }
    if (parts.length === 6 && parts[5] === 'resize' && method === 'POST') {
      const body = JSON.parse(raw.toString('utf8') || '{}') as { cols?: number; rows?: number };
      if (typeof body.cols !== 'number' || typeof body.rows !== 'number') {
        return fail(400, 'invalid_parameter', '`cols` and `rows` are required.', 'cols');
      }
      terminal.cols = body.cols;
      terminal.rows = body.rows;
      return send(200, terminal.toJson(sandbox.id));
    }
    return fail(404, 'route_not_found', 'No such route.');
  }

  #upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const refuse = (status: number, code: string, message: string, headers = ''): void => {
      const text = errorBody(status, code, message);
      socket.end(`HTTP/1.1 ${status} Refused\r\ncontent-type: application/json\r\n${headers}content-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
    };
    const url = new URL(req.url ?? '/', 'http://fake');
    this.requests.push({ method: 'WS', path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.alloc(0), at: Date.now() });
    const injected = this.injected.find((i) => i.method === 'WS' && i.path.test(url.pathname) && i.remaining > 0);
    if (injected) {
      injected.remaining -= 1;
      const parsed = JSON.parse(injected.body) as { error: { code: string; message: string } };
      const headers = Object.entries(injected.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      return refuse(injected.status, parsed.error.code, parsed.error.message, headers);
    }
    if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) return refuse(401, 'invalid_api_key', 'The API key is not valid.');
    const parts = url.pathname.split('/').filter(Boolean); // v1 sandboxes id terminals tid ws
    const sandbox = this.sandboxes.get(parts[2] ?? '');
    const terminal = sandbox?.terminals.get(parts[4] ?? '');
    if (sandbox === undefined || terminal === undefined || parts[5] !== 'ws') return refuse(404, 'terminal_not_found', 'No such terminal.');
    if (terminal.exited) return refuse(409, 'command_exited', 'The terminal has exited.');
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#attach(sandbox, terminal, ws));
  }

  #attach(sandbox: FakeSandbox, terminal: FakeTerminal, ws: WebSocket): void {
    terminal.socket = ws;
    terminal.attaches += 1;
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary && data[0] === 0x00) terminal.input.push(new Uint8Array(data.subarray(1)));
      else if (isBinary && data[0] === 0x01 && data.length === 5) {
        terminal.cols = data.readUInt16BE(1);
        terminal.rows = data.readUInt16BE(3);
        terminal.resizes.push([terminal.cols, terminal.rows]);
      } else terminal.ignored += 1;
    });
    ws.on('close', () => {
      if (terminal.socket === ws) terminal.socket = undefined;
    });
    // The program starts on the first attach, so a test sees its output from the first byte.
    if (terminal.started) return;
    terminal.started = true;
    const finish = (result: ProgramResult): void => {
      if (terminal.exited) return;
      terminal.exited = true;
      terminal.endedAt = Math.floor(Date.now() / 1000);
      const code = typeof result === 'number' ? result : 'signal' in result ? 128 + result.signal : 137;
      terminal.exit = { exit_code: code, signal: null, oom_killed: false };
      if (terminal.socket !== undefined) this.#sendExit(terminal.socket, code);
    };
    const line = lineOf(terminal.argv);
    this.#run(sandbox, terminal, undefined, line, 'user', terminal.cwd, terminal.env, (_stream, bytes) => {
      if (!terminal.exited) terminal.socket?.send(Buffer.concat([Buffer.from([0x00]), Buffer.from(bytes)]));
    }, finish);
  }

  #sendExit(ws: WebSocket, code: number): void {
    if (!this.terminalExitFrame) {
      ws.close(1000, `exit:${code}`);
      return;
    }
    const frame = Buffer.alloc(5);
    frame[0] = 0x03;
    frame.writeInt32BE(code, 1);
    ws.send(frame, () => {
      if (this.terminalCloseAfterExit) ws.close(1000, `exit:${code}`);
    });
  }

  /** Drops a terminal's socket without ending its program. */
  dropTerminalSocket(terminal: FakeTerminal): void {
    terminal.socket?.terminate();
  }

  #files(
    sandbox: FakeSandbox,
    parts: string[],
    method: string,
    url: URL,
    raw: Buffer,
    res: http.ServerResponse,
    send: Send,
    fail: Fail,
  ): void {
    const op = parts[4];
    if (op === 'mkdir' && method === 'POST') {
      const target = (JSON.parse(raw.toString('utf8') || '{}') as { path?: string }).path;
      if (typeof target !== 'string' || !target.startsWith('/')) return fail(400, 'invalid_path', '`path` must be absolute.', 'path');
      if (sandbox.files.has(normalize(target))) return fail(409, 'not_a_directory', 'A file is in the way.', 'path');
      sandbox.addDirs(target);
      return send(200, { object: 'file_stat', path: normalize(target), type: 'dir', size: null, modified_at: 1 });
    }
    if (op === 'move' && method === 'POST') {
      const body = JSON.parse(raw.toString('utf8') || '{}') as { from?: string; to?: string; overwrite?: boolean };
      const [from, to] = [normalize(body.from ?? ''), normalize(body.to ?? '')];
      const file = sandbox.files.get(from);
      if (file === undefined) return fail(404, 'file_not_found', 'No such file.', 'from');
      if (!sandbox.isDir(posix.dirname(to))) return fail(404, 'file_not_found', 'No such directory.', 'to');
      if (sandbox.files.has(to) && body.overwrite !== true) return fail(409, 'path_exists', 'The target exists.', 'to');
      sandbox.files.delete(from);
      sandbox.files.set(to, file);
      return send(200, { object: 'file_stat', path: to, type: 'file', size: file.length, modified_at: 1 });
    }
    const rawPath = url.searchParams.get('path');
    if (rawPath === null || rawPath === '') return fail(400, 'invalid_path', '`path` is required.', 'path');
    if (!rawPath.startsWith('/')) return fail(400, 'invalid_path', '`path` must be absolute.', 'path');
    const path = normalize(rawPath);
    if (op === undefined) {
      if (method === 'GET') {
        if (sandbox.isDir(path)) return fail(409, 'is_a_directory', 'The path is a directory.', 'path');
        const file = sandbox.files.get(path);
        if (file === undefined) return fail(404, 'file_not_found', 'No such file.', 'path');
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        if (this.hangFileBodies) res.write(Buffer.from(file.subarray(0, file.length / 2)));
        else res.end(Buffer.from(file));
        return;
      }
      if (method === 'PUT') {
        if (sandbox.isDir(path)) return fail(409, 'is_a_directory', 'The path is a directory.', 'path');
        sandbox.addDirs(posix.dirname(path));
        sandbox.files.set(path, new Uint8Array(raw));
        return send(200, { object: 'file', path, size: raw.length });
      }
      if (method === 'DELETE') {
        if (sandbox.isDir(path)) return fail(409, 'is_a_directory', 'The path is a directory.', 'path');
        if (!sandbox.files.delete(path)) return fail(404, 'file_not_found', 'No such file.', 'path');
        res.writeHead(204);
        res.end();
        return;
      }
    }
    if (op === 'list' && method === 'GET') {
      if (sandbox.files.has(path)) return fail(409, 'not_a_directory', 'The path is not a directory.', 'path');
      if (!sandbox.isDir(path)) return fail(404, 'file_not_found', 'No such file.', 'path');
      const prefix = path === '/' ? '/' : `${path}/`;
      const data: Record<string, unknown>[] = [];
      for (const dir of sandbox.dirs) {
        if (dir !== path && dir.startsWith(prefix) && !dir.slice(prefix.length).includes('/')) {
          data.push({ name: dir.slice(prefix.length), path: dir, type: 'dir', size: null, modified_at: null });
        }
      }
      for (const [file, bytes] of sandbox.files) {
        if (file.startsWith(prefix) && !file.slice(prefix.length).includes('/')) {
          data.push({ name: file.slice(prefix.length), path: file, type: 'file', size: bytes.length, modified_at: 1 });
        }
      }
      return send(200, { object: 'list', path, data });
    }
    if (op === 'stat' && method === 'GET') {
      if (sandbox.isDir(path)) return send(200, { object: 'file_stat', path, type: 'dir', size: 4096, modified_at: 1 });
      const file = sandbox.files.get(path);
      if (file === undefined) return fail(404, 'file_not_found', 'No such file.', 'path');
      return send(200, { object: 'file_stat', path, type: 'file', size: file.length, modified_at: 1 });
    }
    return fail(404, 'route_not_found', 'No such route.');
  }
}

/** The line a program is found by: the shell line of `bash -lc <line>`, or the argv joined. */
function lineOf(argv: string[]): string {
  if (argv.length === 3 && argv[0] === 'bash' && argv[1] === '-lc') return argv[2] as string;
  return argv.join(' ');
}

/** A handful of shell lines for tests. Anything else is exit 127. */
function builtinProgram(line: string): Program {
  const trimmed = line.trim();
  const echo = /^echo (.*)$/.exec(trimmed);
  if (echo) {
    return async (ctx) => {
      ctx.stdout(`${echo[1]}\n`);
      return 0;
    };
  }
  const exit = /^exit (\d+)$/.exec(trimmed);
  if (exit) return async () => Number(exit[1]);
  if (trimmed === 'pwd') {
    return async (ctx) => {
      ctx.stdout(`${ctx.cwd}\n`);
      return 0;
    };
  }
  if (trimmed === 'whoami') {
    return async (ctx) => {
      ctx.stdout(`${ctx.user}\n`);
      return 0;
    };
  }
  const printenv = /^printenv ([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  if (printenv) {
    return async (ctx) => {
      const value = ctx.env[printenv[1] as string];
      if (value === undefined) return 1;
      ctx.stdout(`${value}\n`);
      return 0;
    };
  }
  if (trimmed === 'cat') {
    // Echoes input until stdin closes; a signal ends it.
    return async (ctx) => {
      const done = (async () => {
        for await (const chunk of ctx.stdin) ctx.stdout(chunk);
        return 0 as ProgramResult;
      })();
      return await Promise.race([done, ctx.signaled.then((n) => ({ signal: n }) as ProgramResult)]);
    };
  }
  if (trimmed === 'sleep infinity') {
    return async (ctx) =>
      await Promise.race([ctx.killed.then(() => ({ signal: 9 }) as ProgramResult), ctx.signaled.then((n) => ({ signal: n }) as ProgramResult)]);
  }
  return async (ctx) => {
    ctx.stderr(`bash: line 1: ${trimmed.split(' ')[0]}: command not found\n`);
    return 127;
  };
}
