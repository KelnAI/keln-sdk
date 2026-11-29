import type { Api } from './api.js';
import { Commands } from './commands.js';
import { KelnError } from './errors.js';
import { Files } from './files.js';
import { type SandboxImage, type SandboxImageCreateOptions, SandboxImages } from './images.js';
import { Terminals } from './terminals.js';
import type {
  CallOptions,
  ListData,
  Network,
  Port,
  SandboxData,
  SandboxListData,
  SandboxState,
  SandboxTemplate,
  SandboxTemplateData,
} from './types.js';
import { newIdempotencyKey, sandboxPath, sleep, untilAborted } from './util.js';

export type SandboxCreateOptions = CallOptions & {
  /** A template from `keln.templates.list()`. The API's default is `base`. */
  template?: string;
  /**
   * One of your images that is `ready`, instead of `template`. The sandbox starts with the image's files, at the image's
   * size unless `cpu` or `memoryMb` are given.
   */
  image?: string;
  /** vCPUs. Defaults to the template's (or image's) size. */
  cpu?: number;
  /** Memory in MiB. Defaults to the template's (or image's) size. */
  memoryMb?: number;
  /** Seconds from creation until the sandbox stops. The API's default is 300. */
  timeoutS?: number;
  /** Environment variables every command gets; a command's own `env` wins. */
  env?: Record<string, string>;
  /** Your labels, returned as given and usable as a list filter. */
  metadata?: Record<string, string>;
  /** Outbound network access at start. Change it later with `sandbox.update()`. */
  network?: Network;
  /** `false` returns at once, with the sandbox maybe still `starting`. Default `true`: waits for it to run. */
  wait?: boolean;
  /** The `Idempotency-Key`. Defaults to a fresh one per call. A retry with it never starts a second sandbox. */
  idempotencyKey?: string;
};

export type SandboxListOptions = CallOptions & {
  /** Only sandboxes with all of these labels. */
  metadata?: Record<string, string>;
  /** Only sandboxes in these states. Without it, the API lists starting, running and paused ones. */
  state?: SandboxState | SandboxState[];
  /** Sandboxes per page, up to 100. The iteration goes through every page either way. */
  limit?: number;
};

export type SandboxUpdateOptions = CallOptions & {
  /** Replaces the network policy whole. */
  network?: Network;
  /** The complete list of ports reachable at their preview URLs; `[]` closes every port. */
  ports?: { port: number; public?: boolean }[];
};

function notRunning(sandbox: Sandbox): KelnError {
  const why = sandbox.endReason === null ? '' : ` (end_reason ${sandbox.endReason})`;
  return new KelnError(`Sandbox ${sandbox.id} is ${sandbox.state}${why}, not running.`, { code: 'sandbox_not_running' });
}

/** Polls until the sandbox leaves `starting`. No deadline; the caller can cancel. */
async function whileStarting(sandbox: Sandbox, signal: AbortSignal | undefined): Promise<void> {
  let delay = 250;
  while (sandbox.state === 'starting') {
    await sleep(delay, signal);
    delay = Math.min(delay * 2, 2000);
    await sandbox.refresh({ signal });
  }
}

/**
 * One sandbox. Its fields are the API's, as of the last answer: `refresh()` reads them again, and every call that
 * changes the sandbox updates them. `await using` deletes it on exit.
 */
export class Sandbox {
  id!: string;
  object!: string;
  /** New states pass through as strings. */
  state!: SandboxState;
  /** The template it started from; for a sandbox started from an image, the image's template. */
  template!: string;
  /** The image it started from, or `null`. */
  image!: string | null;
  cpu!: number;
  memoryMb!: number;
  diskMb!: number;
  createdAt!: number;
  /** When it began running; billing starts here. */
  startedAt!: number | null;
  expiresAt!: number;
  endedAt!: number | null;
  /** When it was paused, while it is `paused`. */
  pausedAt!: number | null;
  /** Why a stopped sandbox stopped. */
  endReason!: string | null;
  metadata!: Record<string, string>;
  network!: Network;
  ports!: Port[];
  /** The secret a private port's requests carry as `X-Keln-Port-Token`, once the sandbox has a port. */
  portToken!: string | null;
  /** The object as the API sent it. */
  raw!: SandboxData;
  readonly commands: Commands;
  readonly files: Files;
  readonly terminals: Terminals;
  readonly #api: Api;

  /** Made by `keln.sandboxes`. */
  constructor(api: Api, data: SandboxData) {
    this.#api = api;
    this.#apply(data);
    this.commands = new Commands(api, data.id);
    this.files = new Files(api, data.id);
    this.terminals = new Terminals(api, data.id);
  }

  #apply(data: SandboxData): this {
    this.raw = data;
    this.id = data.id;
    this.object = data.object;
    this.state = data.state;
    this.template = data.template;
    this.image = data.image ?? null;
    this.cpu = data.cpu;
    this.memoryMb = data.memory_mb;
    this.diskMb = data.disk_mb;
    this.createdAt = data.created_at;
    this.startedAt = data.started_at ?? null;
    this.expiresAt = data.expires_at;
    this.endedAt = data.ended_at ?? null;
    this.pausedAt = data.paused_at ?? null;
    this.endReason = data.end_reason ?? null;
    this.metadata = data.metadata;
    this.network = data.network;
    this.ports = data.ports ?? [];
    this.portToken = data.port_token ?? null;
    return this;
  }

  get #path(): string {
    return sandboxPath(this.id);
  }

  /** Reads the sandbox again and updates this object. */
  async refresh(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<SandboxData>('GET', this.#path, options));
  }

  /** Replaces the sandbox's `network`, its `ports`, or both, while it runs. */
  async update(options: SandboxUpdateOptions): Promise<this> {
    const { signal, ...json } = options;
    return this.#apply(await this.#api.json<SandboxData>('PATCH', this.#path, { json, signal }));
  }

  /** Sets the expiry to now plus `seconds`, shorter or longer than before. */
  async setTimeout(seconds: number, options: CallOptions = {}): Promise<this> {
    const path = `${this.#path}/timeout`;
    return this.#apply(await this.#api.json<SandboxData>('POST', path, { ...options, json: { timeout_s: seconds } }));
  }

  /** Pauses the sandbox with its memory, processes and files kept. Billing stops until it is resumed. */
  async pause(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<SandboxData>('POST', `${this.#path}/pause`, options));
  }

  /** Runs a paused sandbox again and waits for it to run, as a create does. */
  async resume(options: CallOptions & { timeoutS?: number } = {}): Promise<this> {
    const { timeoutS, signal } = options;
    const json = timeoutS === undefined ? undefined : { timeout_s: timeoutS };
    this.#apply(await this.#api.json<SandboxData>('POST', `${this.#path}/resume`, { json, signal }));
    await whileStarting(this, signal);
    if (this.state === 'stopped' || this.state === 'paused') throw notRunning(this);
    return this;
  }

  /**
   * Saves the sandbox's files as an image and waits until it is `ready` or `failed`, as `keln.sandboxImages.create`
   * does. The sandbox keeps running.
   */
  async snapshot(options: SandboxImageCreateOptions = {}): Promise<SandboxImage> {
    return await new SandboxImages(this.#api).create(this.id, options);
  }

  /** Stops the sandbox and deletes its contents; billing ends now. Stopping a stopped sandbox changes nothing. */
  async delete(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<SandboxData>('DELETE', this.#path, options));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.delete();
  }
}

/** `keln.sandboxes`. */
export class Sandboxes {
  readonly #api: Api;

  /** Made by `Keln`. */
  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * Starts a sandbox and waits for it to run, with no deadline of ours. A sandbox that does not reach `running`
   * throws `KelnError` with the code `sandbox_not_running`.
   *
   * An abort ends the call at once. The caller then has no way to reach the sandbox, so it is stopped in the
   * background: the POST carries on without the signal and whatever it started is deleted, so nothing is left billing.
   */
  async create(options: SandboxCreateOptions = {}): Promise<Sandbox> {
    const { template, image, cpu, memoryMb, timeoutS, env, metadata, network, wait, idempotencyKey, signal } = options;
    signal?.throwIfAborted();
    const api = this.#api;
    const pending = api.json<SandboxData>('POST', '/v1/sandboxes', {
      json: { template, image, cpu, memory_mb: memoryMb, timeout_s: timeoutS, env, metadata, network },
      headers: { 'idempotency-key': idempotencyKey ?? newIdempotencyKey() },
    });
    const data = await untilAborted(pending, signal, () => {
      pending.then((started) => api.send('DELETE', sandboxPath(started.id))).catch(() => {});
    });
    const sandbox = new Sandbox(api, data);
    if (wait === false) return sandbox;
    try {
      await whileStarting(sandbox, signal);
    } catch (error) {
      const stop = sandbox.delete().catch(() => {});
      if (!signal?.aborted) await stop;
      throw error;
    }
    if (sandbox.state === 'stopped') throw notRunning(sandbox);
    return sandbox;
  }

  async get(sandboxId: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#api, await this.#api.json<SandboxData>('GET', sandboxPath(sandboxId), options));
  }

  /** Iterates the sandboxes, newest first, through every page. */
  async *list(options: SandboxListOptions = {}): AsyncGenerator<Sandbox> {
    const { metadata, state, limit, signal } = options;
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(metadata ?? {})) query.append(`metadata[${key}]`, value);
    if (state !== undefined) query.append('state', [state].flat().join(','));
    if (limit !== undefined) query.append('limit', String(limit));
    while (true) {
      const page = await this.#api.json<SandboxListData>('GET', '/v1/sandboxes', { query, signal });
      for (const data of page.data) yield new Sandbox(this.#api, data);
      if (!page.has_more || !page.next_cursor) return;
      query.set('after', page.next_cursor);
    }
  }
}

/** `keln.templates`. */
export class Templates {
  readonly #api: Api;

  /** Made by `Keln`. */
  constructor(api: Api) {
    this.#api = api;
  }

  /** The templates a sandbox can start from, with their default sizes. */
  async list(options: CallOptions = {}): Promise<SandboxTemplate[]> {
    const page = await this.#api.json<ListData<SandboxTemplateData>>('GET', '/v1/sandbox-templates', options);
    return page.data.map((raw) => ({
      object: raw.object,
      name: raw.name,
      cpu: raw.cpu,
      memoryMb: raw.memory_mb,
      diskMb: raw.disk_mb,
      raw,
    }));
  }
}
