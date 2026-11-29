import type { Api } from './api.js';
import { KelnApiError, KelnError, apiError } from './errors.js';
import { readEventStream, type ServerSentEvent } from './sse.js';
import type {
  CallOptions,
  CommandData,
  CommandEvent,
  CommandResult,
  CommandState,
  ListData,
} from './types.js';
import { backoffMs, newIdempotencyKey, sandboxPath, sleep, utf8Decoder } from './util.js';

/** What to run: a shell line, through `bash -lc`, or a program and its arguments, run directly. */
export type CommandLine = string | string[];

export type CommandOptions = CallOptions & {
  /** Working directory (absolute). Defaults to the user's home. */
  cwd?: string;
  /** Environment variables, over the sandbox's own. */
  env?: Record<string, string>;
  /** `user` (the API's default) or `root`. */
  user?: 'user' | 'root';
  /** The API's timeout: it kills the command after this many seconds of running. Unset, the command runs on. */
  timeoutS?: number;
  /** Keep stdin open for `command.write()`. */
  stdin?: boolean;
  /** The `Idempotency-Key`. Defaults to a fresh one per call. A retry with it never runs the command twice. */
  idempotencyKey?: string;
};

export type OutputOptions = {
  /** Sees stdout as it arrives. A multi-byte character split across two events arrives whole. */
  onStdout?: (text: string) => void;
  /** Sees stderr as it arrives. */
  onStderr?: (text: string) => void;
};

export type RunOptions = CommandOptions & OutputOptions;

function commandBody(cmd: CommandLine, options: CommandOptions): Record<string, unknown> {
  return {
    ...(typeof cmd === 'string' ? { command: cmd } : { argv: cmd }),
    cwd: options.cwd,
    env: options.env,
    user: options.user,
    timeout_s: options.timeoutS,
    stdin: options.stdin,
  };
}

function parsed(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

/** The data of an event this SDK names. */
function objectOf(api: Api, sse: ServerSentEvent): Record<string, unknown> {
  const value = parsed(sse.data);
  if (value !== null && typeof value === 'object') return value as Record<string, unknown>;
  throw new KelnApiError({
    status: undefined,
    message: `A \`${sse.event}\` event carries data that is not a JSON object.`,
    body: api.redact(sse.data),
  });
}

function eventOf(api: Api, sse: ServerSentEvent): CommandEvent {
  const id = sse.id as string;
  switch (sse.event) {
    case 'error':
      throw apiError(undefined, api.redact(sse.data));
    case 'started': {
      const raw = objectOf(api, sse);
      return { type: 'started', id, commandId: raw.command_id as string, pid: raw.pid as number, raw };
    }
    case 'stdout':
    case 'stderr': {
      const raw = objectOf(api, sse);
      // `new Uint8Array` copies: small Buffers share one pooled ArrayBuffer, which a reader of `.buffer` must not see.
      const data = new Uint8Array(Buffer.from(typeof raw.data === 'string' ? raw.data : '', 'base64'));
      return { type: sse.event, id, data, ts: raw.ts as number | undefined, raw };
    }
    case 'exit': {
      const raw = objectOf(api, sse);
      const exitCode = (raw.exit_code as number | null | undefined) ?? null;
      const signal = (raw.signal as number | null | undefined) ?? null;
      return { type: 'exit', id, exitCode, signal, oomKilled: raw.oom_killed === true, raw };
    }
    default:
      return { type: sse.event, id: sse.id, raw: parsed(sse.data) } as unknown as CommandEvent; // new types pass through
  }
}

/**
 * A command's events, to its `exit` event. `from` starts the command (`POST …/commands`, streamed) or attaches to one
 * that already runs. When the stream drops (it ends early, breaks, or stays silent past `streamIdleTimeoutMs`) this
 * reattaches with `GET …/events` and `Last-Event-ID`, so no event is lost or repeated. It reattaches by the
 * `Keln-Command-Id` header when the stream dropped before `started`. A command the API has not named yet is sent again
 * with the same `Idempotency-Key`, which replays it and never runs it twice.
 *
 * Only a stream that delivers nothing counts against `maxReattachAttempts`. A ping is a delivery, so a long silent
 * command survives any number of drops. `request` retries the attach itself, and a failure it gives up on is final.
 * Every `KelnError` it throws carries `commandId` once the API has named the command, which may still be running.
 */
async function* follow(
  api: Api,
  commandsPath: string,
  from: { body?: unknown; idempotencyKey?: string; commandId?: string; lastEventId?: string },
  signal: AbortSignal | undefined,
): AsyncGenerator<CommandEvent> {
  let { commandId, lastEventId } = from;
  let failures = 0;
  try {
    while (true) {
      const response =
        commandId === undefined
          ? await api.request('POST', commandsPath, {
              json: from.body,
              headers: { accept: 'text/event-stream', 'idempotency-key': from.idempotencyKey as string },
              signal,
            })
          : await api.request('GET', `${commandsPath}/${encodeURIComponent(commandId)}/events`, {
              headers: {
                accept: 'text/event-stream',
                ...(lastEventId !== undefined ? { 'last-event-id': lastEventId } : {}),
              },
              signal,
            });
      commandId ??= response.headers.get('keln-command-id') ?? undefined;
      let failure: unknown = "the event stream ended before it reported the command's exit";
      try {
        if (response.body !== null) {
          const streamed = readEventStream(response.body, api.streamIdleTimeoutMs, () => {
            failures = 0;
          });
          for await (const sse of streamed) {
            const event = eventOf(api, sse);
            if (event.type === 'started') commandId ??= event.commandId;
            lastEventId = event.id ?? lastEventId;
            yield event;
            if (event.type === 'exit') return;
          }
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (error instanceof KelnApiError) throw error; // an `error` event: it ends the stream, the API said why
        failure = error;
      }
      failures += 1;
      if (failures > api.maxReattachAttempts) {
        const which = commandId ? `command ${commandId}` : 'a command that had no id yet';
        throw api.connectionError(failure, `The event stream of ${which} closed and could not be reattached`);
      }
      await sleep(backoffMs(failures, undefined), signal);
    }
  } catch (error) {
    if (error instanceof KelnError) error.commandId ??= commandId;
    throw error;
  }
}

/** Reads a command's events from its first one to its exit. */
async function collect(
  events: AsyncIterable<CommandEvent>,
  commandId: string | undefined,
  options: OutputOptions,
): Promise<CommandResult> {
  const decoders = { stdout: utf8Decoder(), stderr: utf8Decoder() };
  const output = { stdout: '', stderr: '' };
  const notify = { stdout: options.onStdout, stderr: options.onStderr };
  const add = (stream: 'stdout' | 'stderr', text: string): void => {
    if (text === '') return;
    output[stream] += text;
    notify[stream]?.(text);
  };
  let id = commandId;
  let exit: Extract<CommandEvent, { type: 'exit' }> | undefined;
  for await (const event of events) {
    if (event.type === 'started') id = event.commandId;
    else if (event.type === 'stdout' || event.type === 'stderr') {
      add(event.type, decoders[event.type].decode(event.data, { stream: true }));
    } else if (event.type === 'exit') exit = event;
  }
  add('stdout', decoders.stdout.decode());
  add('stderr', decoders.stderr.decode());
  const { exitCode, signal: exitSignal, oomKilled } = exit as NonNullable<typeof exit>; // `follow` ends on `exit` or throws
  return { id: id as string, exitCode, stdout: output.stdout, stderr: output.stderr, exitSignal, oomKilled };
}

/** One command, started in the background or found by id. Its fields are the API's, as of the last answer. */
export class Command {
  id!: string;
  object!: string;
  sandboxId!: string;
  state!: CommandState;
  /** What ran (`["bash", "-lc", "<command>"]` for a shell line). */
  argv!: string[];
  exitCode!: number | null;
  /** The API's `signal`, the signal that ended the command. `signal()` is the call that sends one. */
  exitSignal!: number | null;
  oomKilled!: boolean;
  /** Whether stdin is open for writing. */
  stdin!: boolean;
  startedAt!: number;
  endedAt!: number | null;
  /** The object as the API sent it. */
  raw!: CommandData;
  readonly #api: Api;
  readonly #commandsPath: string;

  /** Made by `sandbox.commands`. */
  constructor(api: Api, data: CommandData) {
    this.#api = api;
    this.#commandsPath = `${sandboxPath(data.sandbox_id)}/commands`;
    this.#apply(data);
  }

  #apply(data: CommandData): this {
    this.raw = data;
    this.id = data.id;
    this.object = data.object;
    this.sandboxId = data.sandbox_id;
    this.state = data.state;
    this.argv = data.argv;
    this.exitCode = data.exit_code ?? null;
    this.exitSignal = data.signal ?? null;
    this.oomKilled = data.oom_killed ?? false;
    this.stdin = data.stdin;
    this.startedAt = data.started_at;
    this.endedAt = data.ended_at ?? null;
    return this;
  }

  get #path(): string {
    return `${this.#commandsPath}/${encodeURIComponent(this.id)}`;
  }

  /** Waits for the exit and returns the command's whole output, from its first event. Aborting leaves it running. */
  async wait(options: CallOptions & OutputOptions = {}): Promise<CommandResult> {
    return await collect(this.events({ signal: options.signal }), this.id, options);
  }

  /** The command's events, from the start or after `lastEventId`, to its `exit` event. It reattaches by itself. */
  events(options: CallOptions & { lastEventId?: string } = {}): AsyncGenerator<CommandEvent> {
    return follow(this.#api, this.#commandsPath, { commandId: this.id, lastEventId: options.lastEventId }, options.signal);
  }

  /** Reads the command again and updates this object. */
  async refresh(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<CommandData>('GET', this.#path, options));
  }

  /** Sends SIGKILL. Killing an exited command changes nothing. */
  async kill(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<CommandData>('DELETE', this.#path, options));
  }

  /** Sends a signal, by name (`SIGTERM`, `TERM`) or number (15). */
  async signal(signal: string | number, options: CallOptions = {}): Promise<this> {
    const path = `${this.#path}/signal`;
    return this.#apply(await this.#api.json<CommandData>('POST', path, { ...options, json: { signal } }));
  }

  /** Writes to the command's stdin, which needs `stdin: true` at the start. */
  async write(data: Uint8Array | string, options: CallOptions = {}): Promise<void> {
    await this.#api.send('POST', `${this.#path}/stdin`, {
      ...options,
      body: typeof data === 'string' ? new TextEncoder().encode(data) : data,
      headers: { 'content-type': 'application/octet-stream' },
    });
  }

  /** Sends end-of-file. Closing a closed stdin changes nothing. */
  async closeStdin(options: CallOptions = {}): Promise<void> {
    await this.#api.send('POST', `${this.#path}/stdin/close`, options);
  }
}

/** The commands of one sandbox: `sandbox.commands`. */
export class Commands {
  readonly #api: Api;
  readonly #path: string;

  /** Made by `Sandbox`. */
  constructor(api: Api, sandboxId: string) {
    this.#api = api;
    this.#path = `${sandboxPath(sandboxId)}/commands`;
  }

  /** Runs a command, waits for its exit and returns its result. Aborting stops the waiting, not the command. */
  async run(cmd: CommandLine, options: RunOptions = {}): Promise<CommandResult> {
    return await collect(this.stream(cmd, options), undefined, options);
  }

  /** Runs a command and iterates its events: `started`, `stdout`, `stderr`, `exit`. It reattaches by itself. */
  stream(cmd: CommandLine, options: CommandOptions = {}): AsyncGenerator<CommandEvent> {
    const idempotencyKey = options.idempotencyKey ?? newIdempotencyKey();
    return follow(this.#api, this.#path, { body: commandBody(cmd, options), idempotencyKey }, options.signal);
  }

  /** Starts a command in the background and returns it at once. */
  async start(cmd: CommandLine, options: CommandOptions = {}): Promise<Command> {
    const data = await this.#api.json<CommandData>('POST', this.#path, {
      json: { ...commandBody(cmd, options), background: true },
      headers: { 'idempotency-key': options.idempotencyKey ?? newIdempotencyKey() },
      signal: options.signal,
    });
    return new Command(this.#api, data);
  }

  async get(commandId: string, options: CallOptions = {}): Promise<Command> {
    const path = `${this.#path}/${encodeURIComponent(commandId)}`;
    return new Command(this.#api, await this.#api.json<CommandData>('GET', path, options));
  }

  /** The sandbox's commands, running and exited, newest first. */
  async list(options: CallOptions = {}): Promise<Command[]> {
    const page = await this.#api.json<ListData<CommandData>>('GET', this.#path, options);
    return page.data.map((data) => new Command(this.#api, data));
  }
}
