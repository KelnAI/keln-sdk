import { Keln, KelnError, type Command, type CommandEvent, type ExitEvent, type KelnOptions, type Port, type Sandbox } from '@keln.ai/sdk';
import { McpServer, type CallToolResult, type ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

export const VERSION = '0.1.0';

/** The answer when `take` refuses a call's bytes. */
export const BUSY_MESSAGE = 'This server is busy right now. Retry in a few seconds.';

/**
 * `n` bytes in MiB to one decimal for a message: `8 MB`, `12.5 MB`. `up` rounds up, so a size just past a limit never
 * reads as the limit itself.
 */
export const mb = (n: number, up = false): string => {
  const tenths = (n / 1_048_576) * 10;
  return `${(up ? Math.ceil(tenths) : Math.round(tenths)) / 10} MB`;
};

/** Bytes a call may hold at once: `take` answers false to refuse them. */
export type ByteHold = { take(bytes: number): boolean };

/** Every tool's name, in the order the server registers them. */
export const TOOL_NAMES = [
  'create_sandbox', 'list_sandboxes', 'get_sandbox', 'delete_sandbox', 'set_sandbox_timeout', 'pause_sandbox',
  'resume_sandbox', 'snapshot_sandbox', 'list_images', 'delete_image', 'run_command', 'command_output', 'send_stdin',
  'kill_command', 'read_file', 'write_file', 'list_files', 'open_port', 'web_search', 'web_fetch',
] as const;

/** The `max_output_chars` of a call that sets none. */
const OUTPUT_CHARS = 30_000;

/** The most `max_output_chars` takes. */
export const MAX_OUTPUT_CHARS = 100_000;

/** How long `command_output` reads a running command at the least. */
const CATCH_UP_MS = 1000;

/**
 * How recently a read must have seen output, when its deadline stops it, to count as stopped with output still
 * arriving.
 */
const ARRIVING_MS = 250;

/** What `command_output` adds to a result when its read stopped with output still arriving. */
const STOPPED_EARLY =
  'The read ran out of time while output was still arriving, so stdout and stderr may end before the latest output. ' +
  'Call again with a larger wait_s to read further.';

/** The longest timer Node keeps. A longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const SOMETHING_WENT_WRONG = 'Something went wrong. Please try again.';

/** What a client shows the model about this server as a whole. */
export const INSTRUCTIONS =
  'Keln sandboxes are Linux machines in the cloud for running code. A sandbox bills while it runs, so delete or pause ' +
  'it when you are done. It stops by itself after its timeout, 300 seconds unless you set one, and its files are ' +
  'deleted with it: give long work enough time with set_sandbox_timeout. Run commands that take more than about a ' +
  'minute in the background and read them with command_output. web_search and web_fetch bill per call.';

/** Image files read_file shows inline instead of as text: their signatures, and the largest one it sends. */
const IMAGE_TYPES: Array<[string, (b: Uint8Array) => boolean]> = [
  ['image/png', (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/gif', (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38],
  ['image/webp', (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50],
];
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

/** Pure: the image type of `bytes` by their first bytes, or undefined. */
export function imageType(bytes: Uint8Array): string | undefined {
  return IMAGE_TYPES.find(([, is]) => bytes.length >= 12 && is(bytes))?.[0];
}

/** A tool answer that isn't one text block: an image the client can show, with a line of text beside it. */
class Rich {
  constructor(readonly content: CallToolResult['content']) {}
}

/** The start and the end of one output stream, at most `max` characters of it, however long it runs. */
class Output {
  readonly #decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  readonly #startMax: number;
  readonly #endMax: number;
  #start = '';
  #end = '';
  #length = 0;

  constructor(max: number) {
    this.#startMax = Math.ceil(max / 2);
    this.#endMax = Math.floor(max / 2);
  }

  /** `bytes` may end inside a character; the next call finishes it. */
  add(bytes: Uint8Array): void {
    this.#keep(this.#decoder.decode(bytes, { stream: true }));
  }

  /** Flushes a character left unfinished at the end of the stream. */
  end(): void {
    this.#keep(this.#decoder.decode());
  }

  #keep(text: string): void {
    this.#length += text.length;
    const room = this.#startMax - this.#start.length;
    this.#start += text.slice(0, room);
    this.#end += text.slice(room);
    if (this.#end.length > 2 * this.#endMax) this.#end = this.#end.slice(this.#end.length - this.#endMax);
  }

  /**
   * The text, with a note where it cut the middle. A cut never leaves half of a surrogate pair. `partial`: the read
   * stopped before the end of the output, so the note says its count covers only what the read reached.
   */
  text(partial = false): string {
    if (this.#length <= this.#startMax + this.#endMax) return this.#start + this.#end;
    const start = this.#start.replace(/[\uD800-\uDBFF]$/, '');
    const end = this.#end.slice(this.#end.length - this.#endMax).replace(/^[\uDC00-\uDFFF]/, '');
    const cut = this.#length - start.length - end.length;
    return `${start}\n[... ${cut} characters cut${partial ? ' from the output read so far' : ''} ...]\n${end}`;
  }
}

/** Reads a command's events to its exit, or until `deadline` aborts them, and holds only what the result shows. */
async function readOutput(events: AsyncIterable<CommandEvent>, maxChars: number, deadline?: AbortSignal) {
  const stdout = new Output(maxChars);
  const stderr = new Output(maxChars);
  let commandId: string | undefined;
  let exit: ExitEvent | undefined;
  let lastOutput = Number.NEGATIVE_INFINITY;
  try {
    for await (const event of events) {
      if (event.type === 'started') commandId = event.commandId;
      else if (event.type === 'stdout' || event.type === 'stderr') {
        (event.type === 'stdout' ? stdout : stderr).add(event.data);
        lastOutput = performance.now();
      } else if (event.type === 'exit') exit = event;
    }
  } catch (error) {
    if (!deadline?.aborted) throw error;
  }
  if (exit !== undefined) {
    // Not on a read cut short: its last character may be half arrived, and the next read gets it whole.
    stdout.end();
    stderr.end();
  }
  // The deadline stopped a replay, or a command still printing: what the read holds may end before the latest output.
  const partial = exit === undefined && deadline?.aborted === true && performance.now() - lastOutput < ARRIVING_MS;
  return {
    exited: exit !== undefined,
    command_id: commandId,
    exit_code: exit?.exitCode ?? null,
    signal: exit?.signal ?? null,
    oom_killed: exit?.oomKilled ?? false,
    stdout: stdout.text(partial),
    stderr: stderr.text(partial),
    note: partial ? STOPPED_EARLY : undefined,
  };
}

/** Adds ` keln-mcp/<version>` to the SDK's `User-Agent`, so every request names this server and its version. */
function withClientName(send: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('user-agent', `${headers.get('user-agent')} keln-mcp/${VERSION}`);
    return await send(input, { ...init, headers });
  };
}

const sandboxId = z.string().describe('The sandbox id.');
const imageId = z.string().describe('The image id, from snapshot_sandbox or list_images.');
const commandId = z.string().describe('The command id from run_command.');
const path = z.string().describe('An absolute path, such as /home/user/app.py.');
const strings = z.record(z.string(), z.string());
const maxOutputChars = z
  .number()
  .int()
  .min(0)
  .max(MAX_OUTPUT_CHARS)
  .default(OUTPUT_CHARS)
  .describe(
    'Characters to keep of stdout and of stderr, up to 100,000: half from the start, half from the end. A note marks the cut.',
  );

const network = z.strictObject({
  internet: z.boolean().optional().describe('Outbound internet access. Default true.'),
  allow: z.array(z.string()).optional().describe('Domains, IPv4 addresses or CIDRs reachable even with internet false.'),
  deny: z.array(z.string()).optional().describe('Domains, IPv4 addresses or CIDRs always blocked.'),
});

/**
 * Per-call limits a server can set. Each is off when unset, as in the stdio server.
 */
export type ToolLimits = {
  /** The largest file `write_file` takes, in bytes (the file, not its base64). */
  writeFileBytes?: number;
  /** The largest file `read_file` returns, in bytes: it reads the file as it streams in and stops past this. */
  readFileBytes?: number;
  /** The bytes this call may hold: `read_file` takes the bytes it reads from it. They are given back when the call's
   * answer has been sent, since the answer carries them until then. */
  hold?: ByteHold;
  /** Told each time a limit refuses a call, by the limit's name. */
  onLimit?: (limit: string) => void;
};

/** Pure: the bytes a base64 text decodes to (whitespace skipped, as `Buffer.from` does), counted without decoding. */
export function base64Size(text: string): number {
  let chars = 0;
  let pad = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) continue;
    chars += 1;
    pad = c === 0x3d ? pad + 1 : 0;
  }
  return Math.max(0, Math.floor((chars * 3) / 4) - Math.min(pad, 2));
}

/**
 * One factory, one API client. `serveStdio` calls the factory once per opening of a connection, and may throw the first
 * server away, so the servers are cheap. Throws `KelnError` without an API key, before anything connects.
 */
export function serverFactory(options: KelnOptions = {}, limits: ToolLimits = {}): () => McpServer {
  const keln = new Keln({ ...options, fetch: withClientName(options.fetch ?? globalThis.fetch.bind(globalThis)) });
  const apiKey = (options.apiKey || process.env.KELN_API_KEY) as string;
  const clean = (text: string): string => text.replaceAll(apiKey, '[redacted]');

  /** A tool's answer as text, a call the API refused as `<code>: <message>`, anything else as a generic failure. */
  const tool =
    <Args>(handler: (args: Args, signal: AbortSignal) => Promise<unknown>) =>
    async (args: Args, ctx: ServerContext): Promise<CallToolResult> => {
      const { signal } = ctx.mcpReq;
      try {
        const value = await handler(args, signal);
        if (value instanceof Rich) return { content: value.content };
        if (typeof value === 'string') return { content: [{ type: 'text', text: clean(value) }] };
        const text = clean(JSON.stringify(value));
        // Structured too, for clients that read it: an object as it is, a list as { items }, both from the cleaned text.
        const structured = JSON.parse(text) as unknown;
        return {
          content: [{ type: 'text', text }],
          structuredContent: (Array.isArray(structured) ? { items: structured } : structured) as Record<string, unknown>,
        };
      } catch (error) {
        let text = SOMETHING_WENT_WRONG;
        if (error instanceof KelnError) text = `${error.code ?? 'keln_error'}: ${error.message}`;
        else if (!signal.aborted) console.error(clean(`keln-mcp: ${error instanceof Error ? error.stack : String(error)}`));
        return { content: [{ type: 'text', text: clean(text) }], isError: true };
      }
    };

  const findCommand = async (sandbox: string, command: string, signal: AbortSignal): Promise<Command> => {
    return await (await keln.sandboxes.get(sandbox, { signal })).commands.get(command, { signal });
  };

  /**
   * A file's bytes for read_file. With a cap, the file is read as it streams in, and the read stops past the cap, which
   * closes the transfer. With a hold, the bytes are taken from it as they arrive.
   */
  const readCapped = async (sandbox: Sandbox, file: string, signal: AbortSignal): Promise<Uint8Array> => {
    const cap = limits.readFileBytes !== undefined && limits.readFileBytes > 0 ? limits.readFileBytes : undefined;
    const hold = limits.hold;
    if (cap === undefined && hold === undefined) return await sandbox.files.read(file, { signal });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of sandbox.files.stream(file, { signal })) {
      size += chunk.length;
      if (cap !== undefined && size > cap) {
        limits.onLimit?.('read_file');
        throw new KelnError(`${file} is larger than ${mb(cap)}, the most read_file returns. Read part of it with run_command, for example with head or tail.`, {
          code: 'file_too_large',
        });
      }
      if (hold !== undefined && !hold.take(chunk.length)) {
        limits.onLimit?.('inflight');
        throw new KelnError(BUSY_MESSAGE, { code: 'server_busy' });
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  };

  // The API takes `ports` whole, so two calls at once must not each write back the list they read.
  let portUpdates: Promise<unknown> = Promise.resolve();

  return () => {
    const server = new McpServer({ name: 'keln', version: VERSION }, { instructions: INSTRUCTIONS });

    server.registerTool(
      'create_sandbox',
      {
        title: 'Create sandbox',
        description:
          'Starts a Linux sandbox and waits until it is running. With image, it starts with the files of an image that ' +
          'snapshot_sandbox saved. It stops by itself after timeout_s, 300 seconds by default, and its files are deleted ' +
          'with it, so ask for enough time or extend it with set_sandbox_timeout. A sandbox bills while it runs: delete ' +
          'or pause it when you finish.',
        inputSchema: z.strictObject({
          template: z.string().optional().describe('The template to start from. Default: base.'),
          image: z
            .string()
            .optional()
            .describe('An image id from snapshot_sandbox or list_images, instead of template: the sandbox starts with its files.'),
          cpu: z.number().int().optional().describe('vCPUs. Default: the size of the template or image.'),
          memory_mb: z.number().int().optional().describe('Memory in MiB. Default: the size of the template or image.'),
          timeout_s: z.number().int().optional().describe('Seconds until the sandbox stops. Default 300, at most 86400.'),
          metadata: strings.optional().describe('Your labels. list_sandboxes can filter by them.'),
          network: network.optional().describe('Outbound network access.'),
          env: strings.optional().describe('Environment variables for every command.'),
        }),
        annotations: { destructiveHint: false },
      },
      tool(async ({ template, image, cpu, memory_mb, timeout_s, metadata, network, env }, signal) => {
        const options = { template, image, cpu, memoryMb: memory_mb, timeoutS: timeout_s, metadata, network, env, signal };
        return (await keln.sandboxes.create(options)).raw;
      }),
    );

    server.registerTool(
      'list_sandboxes',
      {
        title: 'List sandboxes',
        description: 'Lists your sandboxes, newest first. Without state it lists the starting, running and paused ones.',
        inputSchema: z.strictObject({
          state: z.array(z.string()).optional().describe('Only these states: starting, running, paused, stopped.'),
          metadata: strings.optional().describe('Only sandboxes with all of these labels.'),
        }),
        annotations: { readOnlyHint: true },
      },
      tool(async ({ state, metadata }, signal) => {
        const sandboxes: unknown[] = [];
        for await (const sandbox of keln.sandboxes.list({ state, metadata, signal })) sandboxes.push(sandbox.raw);
        return sandboxes;
      }),
    );

    server.registerTool(
      'get_sandbox',
      {
        title: 'Get sandbox',
        description: 'Reads one sandbox: its state, expiry, size and open ports. A stopped one says why in end_reason.',
        inputSchema: z.strictObject({ sandbox_id: sandboxId }),
        annotations: { readOnlyHint: true },
      },
      tool(async ({ sandbox_id }, signal) => (await keln.sandboxes.get(sandbox_id, { signal })).raw),
    );

    server.registerTool(
      'delete_sandbox',
      {
        title: 'Delete sandbox',
        description:
          'Stops a sandbox now and deletes it. Billing ends, and its files are lost for good. pause_sandbox keeps them.',
        inputSchema: z.strictObject({ sandbox_id: sandboxId }),
        annotations: { destructiveHint: true },
      },
      tool(async ({ sandbox_id }, signal) => {
        const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
        return (await sandbox.delete({ signal })).raw;
      }),
    );

    server.registerTool(
      'set_sandbox_timeout',
      {
        title: 'Set sandbox timeout',
        description:
          'Sets a sandbox to stop timeout_s seconds from now, sooner or later than before. A sandbox runs at most 24 hours ' +
          'from its creation or its last resume.',
        inputSchema: z.strictObject({
          sandbox_id: sandboxId,
          timeout_s: z.number().int().describe('Seconds from now until the sandbox stops.'),
        }),
        annotations: { idempotentHint: true, destructiveHint: true },
      },
      tool(async ({ sandbox_id, timeout_s }, signal) => {
        const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
        return (await sandbox.setTimeout(timeout_s, { signal })).raw;
      }),
    );

    server.registerTool(
      'pause_sandbox',
      {
        title: 'Pause sandbox',
        description:
          'Pauses a sandbox with its memory, processes and files kept. Billing stops until resume_sandbox. Other calls to ' +
          'it fail with sandbox_paused. It is kept for 30 days.',
        inputSchema: z.strictObject({ sandbox_id: sandboxId }),
        annotations: { idempotentHint: true, destructiveHint: false },
      },
      tool(async ({ sandbox_id }, signal) => {
        const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
        return (await sandbox.pause({ signal })).raw;
      }),
    );

    server.registerTool(
      'resume_sandbox',
      {
        title: 'Resume sandbox',
        description:
          'Resumes a paused sandbox as it was and waits until it is running. It bills again. timeout_s moves its expiry ' +
          'to that many seconds from now, when that is later than the expiry it has.',
        inputSchema: z.strictObject({
          sandbox_id: sandboxId,
          timeout_s: z.number().int().optional().describe('Seconds from now until the sandbox stops.'),
        }),
        annotations: { idempotentHint: true, destructiveHint: false },
      },
      tool(async ({ sandbox_id, timeout_s }, signal) => {
        const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
        return (await sandbox.resume({ timeoutS: timeout_s, signal })).raw;
      }),
    );

    server.registerTool(
      'snapshot_sandbox',
      {
        title: 'Save sandbox as image',
        description:
          "Saves a running sandbox's files (its whole disk, not its memory or running processes) as an image, and waits " +
          'until the image is ready. create_sandbox with image then starts new sandboxes with those files. The sandbox ' +
          'keeps running. Environment variables given at create_sandbox are not saved. A paused sandbox cannot be saved: ' +
          'resume it first. An image bills by its size while it is stored, and you can keep at most 20: delete_image ' +
          'makes room. If saving fails, the image comes back with state failed and error saying why.',
        inputSchema: z.strictObject({
          sandbox_id: sandboxId,
          metadata: strings.optional().describe('Your labels for the image.'),
        }),
        annotations: { destructiveHint: false },
      },
      tool(async ({ sandbox_id, metadata }, signal) => (await keln.sandboxImages.create(sandbox_id, { metadata, signal })).raw),
    );

    server.registerTool(
      'list_images',
      {
        title: 'List images',
        description:
          "Lists your images, newest first: each one's id, state, size and the sandbox it was saved from. Without state it " +
          'lists the creating, ready and failed ones.',
        inputSchema: z.strictObject({
          state: z.array(z.string()).optional().describe('Only these states: creating, ready, failed.'),
        }),
        annotations: { readOnlyHint: true },
      },
      tool(async ({ state }, signal) => {
        const images: unknown[] = [];
        for await (const image of keln.sandboxImages.list({ state, signal })) images.push(image.raw);
        return images;
      }),
    );

    server.registerTool(
      'delete_image',
      {
        title: 'Delete image',
        description: 'Deletes an image for good. Its storage billing ends, and sandboxes already started from it keep running.',
        inputSchema: z.strictObject({ image_id: imageId }),
        annotations: { destructiveHint: true },
      },
      tool(async ({ image_id }, signal) => (await keln.sandboxImages.delete(image_id, { signal })).raw),
    );

    server.registerTool(
      'run_command',
      {
        title: 'Run command',
        description:
          'Runs a shell line in a sandbox through bash -lc and waits for it to exit. A non-zero exit is a normal result. ' +
          'Run a command that takes more than about a minute in the background: with background true, this tool returns ' +
          "the command_id at once, and command_output reads the command's output. A command stops with its sandbox, so " +
          'extend the sandbox first for long work.',
        inputSchema: z
          .strictObject({
            sandbox_id: sandboxId,
            command: z.string().min(1).describe('The shell line.'),
            background: z.boolean().default(false).describe('Return the command_id at once instead of waiting.'),
            cwd: z.string().optional().describe('Working directory, absolute. Default: the user home, /home/user.'),
            env: strings.optional().describe("Environment variables for this command. They override the sandbox's variables of the same name."),
            user: z.enum(['user', 'root']).optional().describe('The account that runs the command. Default: user.'),
            timeout_s: z.number().int().optional().describe('Kill the command after this many seconds. Default: no limit.'),
            stdin: z.boolean().optional().describe('Keep stdin open for send_stdin. Needs background true.'),
            max_output_chars: maxOutputChars,
          })
          // A foreground call returns only at the exit, so nothing could ever write to that stdin.
          .refine(({ background, stdin }) => background || !stdin, {
            message: 'Set background to true to use stdin.',
            path: ['stdin'],
          }),
        annotations: { destructiveHint: true, openWorldHint: true },
      },
      tool(async ({ sandbox_id, command, background, cwd, env, user, timeout_s, stdin, max_output_chars }, signal) => {
        const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
        const options = { cwd, env, user, timeoutS: timeout_s, stdin, signal };
        if (background) {
          const started = await sandbox.commands.start(command, options);
          return { command_id: started.id, state: started.state };
        }
        const { exited: _, ...output } = await readOutput(sandbox.commands.stream(command, options), max_output_chars);
        return output;
      }),
    );

    server.registerTool(
      'command_output',
      {
        title: 'Read command output',
        description:
          "Reads a command's stdout and stderr from its start, waiting up to wait_s seconds for it to exit. With wait_s 0 " +
          'it takes about a second. state says if it still runs. A note says when the read stopped while output was ' +
          'still arriving: call again with a larger wait_s to read further.',
        inputSchema: z.strictObject({
          sandbox_id: sandboxId,
          command_id: commandId,
          wait_s: z.number().int().min(0).default(0).describe('Seconds to wait for the exit.'),
          max_output_chars: maxOutputChars,
        }),
        annotations: { readOnlyHint: true },
      },
      tool(async ({ sandbox_id, command_id, wait_s, max_output_chars }, signal) => {
        const command = await findCommand(sandbox_id, command_id, signal);
        // The events of an exited command end at its `exit`, so only a running one needs a deadline.
        const deadline =
          command.state === 'exited' ? undefined : AbortSignal.timeout(Math.min(Math.max(wait_s * 1000, CATCH_UP_MS), MAX_TIMER_MS));
        const events = command.events({ signal: deadline === undefined ? signal : AbortSignal.any([signal, deadline]) });
        const { exited, note, ...output } = await readOutput(events, max_output_chars, deadline);
        return { ...output, command_id, state: exited ? 'exited' : command.state, note };
      }),
    );

    server.registerTool(
      'send_stdin',
      {
        title: 'Send input to command',
        description:
          "Writes text to a background command's stdin, which needs stdin true on run_command. close true then sends " +
          'end-of-file.',
        inputSchema: z.strictObject({
          sandbox_id: sandboxId,
          command_id: commandId,
          data: z.string().default('').describe('The text to write.'),
          close: z.boolean().default(false).describe('Close stdin after writing.'),
        }),
        annotations: { destructiveHint: true },
      },
      tool(async ({ sandbox_id, command_id, data, close }, signal) => {
        const command = await findCommand(sandbox_id, command_id, signal);
        if (data !== '') await command.write(data, { signal });
        if (close) await command.closeStdin({ signal });
        return { command_id, written: data.length, closed: close };
      }),
    );

    server.registerTool(
      'kill_command',
      {
        title: 'Stop command',
        description: 'Kills a command with SIGKILL. It gets no chance to clean up. Killing an exited command changes nothing.',
        inputSchema: z.strictObject({ sandbox_id: sandboxId, command_id: commandId }),
        annotations: { destructiveHint: true },
      },
      tool(async ({ sandbox_id, command_id }, signal) => {
        const command = await findCommand(sandbox_id, command_id, signal);
        return (await command.kill({ signal })).raw;
      }),
    );

    server.registerTool(
      'read_file',
      {
        title: 'Read file',
        description:
          'Reads a file from a sandbox as UTF-8 text. A PNG, JPEG, GIF or WebP image of up to 5 MB comes back as an image ' +
          'you can see. Any other file that is not text needs encoding base64.',
        inputSchema: z.strictObject({
          sandbox_id: sandboxId,
          path,
          encoding: z.enum(['utf8', 'base64']).default('utf8').describe('How to return the bytes.'),
        }),
        annotations: { readOnlyHint: true },
      },
      tool(async ({ sandbox_id, path, encoding }, signal) => {
        const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
        const bytes = await readCapped(sandbox, path, signal);
        if (encoding === 'base64') return Buffer.from(bytes).toString('base64');
        const type = imageType(bytes);
        if (type !== undefined) {
          if (bytes.length > MAX_INLINE_IMAGE_BYTES) {
            throw new KelnError(`${path} is an image larger than 5 MB. Read it with encoding base64, or make it smaller first.`, {
              code: 'image_too_large',
            });
          }
          return new Rich([
            { type: 'text', text: `${path}: ${type}, ${bytes.length} bytes.` },
            { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: type },
          ]);
        }
        try {
          return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          throw new KelnError(`${path} is not UTF-8 text. Read it with encoding base64.`, { code: 'not_utf8' });
        }
      }),
    );

    server.registerTool(
      'write_file',
      {
        title: 'Write file',
        description:
          'Writes a file in a sandbox, replacing any file at that path and making missing parent directories. Takes UTF-8 ' +
          'text, or base64 with encoding base64.',
        inputSchema: z
          .strictObject({
            sandbox_id: sandboxId,
            path,
            content: z.string().describe('The file, as text or base64.'),
            encoding: z.enum(['utf8', 'base64']).default('utf8').describe('How content is encoded: utf8 or base64.'),
          })
          // Buffer.from skips what it can't read, which would write a damaged file and call it a success. It also
          // skips line breaks, which is right: the base64 tool wraps its output.
          .refine(({ content, encoding }) => encoding !== 'base64' || z.base64().safeParse(content.replace(/\s/g, '')).success, {
            message: 'content is not valid base64.',
            path: ['content'],
          }),
        annotations: { destructiveHint: true },
      },
      tool(async ({ sandbox_id, path, content, encoding }, signal) => {
        const cap = limits.writeFileBytes;
        if (cap !== undefined && cap > 0) {
          // Judged before anything is decoded or sent: the text's length is enough.
          const size = encoding === 'base64' ? base64Size(content) : Buffer.byteLength(content, 'utf8');
          if (size > cap) {
            limits.onLimit?.('write_file');
            throw new KelnError(`write_file takes files of up to ${mb(cap)}; this one is ${mb(size, true)}. Write it in parts and join them with run_command.`, {
              code: 'file_too_large',
            });
          }
        }
        const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
        const data = encoding === 'base64' ? Buffer.from(content, 'base64') : content;
        return (await sandbox.files.write(path, data, { signal })).raw;
      }),
    );

    server.registerTool(
      'list_files',
      {
        title: 'List files',
        description: "Lists a directory in a sandbox: each entry's name, path, type, size and modified time.",
        inputSchema: z.strictObject({ sandbox_id: sandboxId, path }),
        annotations: { readOnlyHint: true },
      },
      tool(async ({ sandbox_id, path }, signal) => {
        const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
        return (await sandbox.files.list(path, { signal })).map((entry) => entry.raw);
      }),
    );

    server.registerTool(
      'open_port',
      {
        title: 'Open preview port',
        description:
          'Gives a port of a sandbox a preview URL and keeps the ports already open. A program in the sandbox must listen on ' +
          'the port. A private port needs the returned port_token in an X-Keln-Port-Token header; public true opens it to ' +
          'anyone with the URL. A port already open comes back as it is.',
        inputSchema: z.strictObject({
          sandbox_id: sandboxId,
          port: z.number().int().describe('The port the program listens on.'),
          public: z.boolean().default(false).describe('Open to anyone with the URL.'),
        }),
        annotations: { destructiveHint: false },
      },
      tool(async ({ sandbox_id, port, public: isPublic }, signal) => {
        const open = async (): Promise<Port & { port_token?: string | null }> => {
          const sandbox = await keln.sandboxes.get(sandbox_id, { signal });
          if (!sandbox.ports.some((p) => p.port === port)) {
            const ports = sandbox.ports.map((p) => ({ port: p.port, public: p.public }));
            await sandbox.update({ ports: [...ports, { port, public: isPublic }], signal });
          }
          const entry = sandbox.ports.find((p) => p.port === port) as Port;
          return entry.public ? entry : { ...entry, port_token: sandbox.portToken };
        };
        const opened = portUpdates.then(open);
        portUpdates = opened.catch(() => undefined);
        return await opened;
      }),
    );

    server.registerTool(
      'web_search',
      {
        title: 'Search the web',
        description:
          'Searches the web. Returns ranked pages: url, title, the passage that matched, and a date when the search ' +
          'engine has one. Each call bills one search. web_fetch reads a page in full. For prices, scores and other ' +
          'data that changes, set max_age_hours: it keeps only pages the search engine read within that time, and ' +
          'returns fewer results.',
        inputSchema: z.strictObject({
          query: z.string().describe('What to search for.'),
          max_results: z.number().int().min(1).max(20).optional().describe('Results to return, 1 to 20. Default 10.'),
          allowed_domains: z.array(z.string()).optional().describe('Keep results to these sites, such as arxiv.org.'),
          blocked_domains: z.array(z.string()).optional().describe('Remove these sites.'),
          max_age_hours: z.number().int().min(0).max(720).optional().describe('Only pages the search engine read within this many hours, up to 720.'),
        }),
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      tool(async ({ query, max_results, allowed_domains, blocked_domains, max_age_hours }, signal) => {
        const options = {
          maxResults: max_results,
          allowedDomains: allowed_domains,
          blockedDomains: blocked_domains,
          maxAgeHours: max_age_hours,
          signal,
        };
        return await keln.web.search(query, options);
      }),
    );

    server.registerTool(
      'web_fetch',
      {
        title: 'Read web pages',
        description:
          'Reads up to 5 web pages as clean text. With query, each page returns the passages most relevant to the ' +
          'query, which suits a long page. Without query, each page returns its start. URLs that could not be read are ' +
          'listed in failed, and a call where every URL failed bills nothing.',
        inputSchema: z.strictObject({
          urls: z.array(z.string()).min(1).max(5).describe('http(s) URLs, 1 to 5.'),
          query: z.string().optional().describe('What to look for on the pages.'),
          max_chars: z
            .number()
            .int()
            .min(500)
            .optional()
            .describe('Characters to keep of each page, 500 to 100,000. Default 100,000.'),
        }),
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      tool(async ({ urls, query, max_chars }, signal) => {
        return await keln.web.fetch(urls, { query, maxChars: max_chars, signal });
      }),
    );

    return server;
  };
}
