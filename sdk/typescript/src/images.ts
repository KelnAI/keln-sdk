import type { Api } from './api.js';
import type { CallOptions, SandboxImageData, SandboxImageError, SandboxImageListData, SandboxImageState } from './types.js';
import { imagePath, newIdempotencyKey, sandboxPath, sleep, untilAborted } from './util.js';

export type SandboxImageCreateOptions = CallOptions & {
  /** Your labels, returned as given. */
  metadata?: Record<string, string>;
  /** `false` returns at once, with the image still `creating`. Default `true`: waits until it is `ready` or `failed`. */
  wait?: boolean;
  /** The `Idempotency-Key`. Defaults to a fresh one per call. A retry with it never saves a second image. */
  idempotencyKey?: string;
};

export type SandboxImageListOptions = CallOptions & {
  /** Only images in these states. Without it, the API lists creating, ready and failed ones. */
  state?: SandboxImageState | SandboxImageState[];
  /** Images per page, up to 100. The iteration goes through every page either way. */
  limit?: number;
};

/** Polls until the image leaves `creating`. No deadline; the caller can cancel. */
async function whileCreating(image: SandboxImage, signal: AbortSignal | undefined): Promise<void> {
  let delay = 250;
  while (image.state === 'creating') {
    await sleep(delay, signal);
    delay = Math.min(delay * 2, 2000);
    await image.refresh({ signal });
  }
}

/**
 * One image: a sandbox's files, saved so new sandboxes start from them (`keln.sandboxes.create({ image: image.id })`).
 * Its fields are the API's, as of the last answer: `refresh()` reads them again, and every call that changes the image
 * updates them.
 */
export class SandboxImage {
  id!: string;
  object!: string;
  /** New states pass through as strings. */
  state!: SandboxImageState;
  /** The sandbox it was saved from. */
  sandboxId!: string;
  /** The template that sandbox started from (through any images in between). */
  template!: string;
  /** The default vCPUs of a sandbox started from it (the saved sandbox's). */
  cpu!: number;
  memoryMb!: number;
  diskMb!: number;
  /** Its stored size, which storage is billed on; `null` until `ready`. */
  sizeBytes!: number | null;
  createdAt!: number;
  readyAt!: number | null;
  /** Why a `failed` image failed. */
  error!: SandboxImageError | null;
  metadata!: Record<string, string>;
  /** The object as the API sent it. */
  raw!: SandboxImageData;
  readonly #api: Api;

  /** Made by `keln.sandboxImages` and `sandbox.snapshot()`. */
  constructor(api: Api, data: SandboxImageData) {
    this.#api = api;
    this.#apply(data);
  }

  #apply(data: SandboxImageData): this {
    this.raw = data;
    this.id = data.id;
    this.object = data.object;
    this.state = data.state;
    this.sandboxId = data.sandbox_id;
    this.template = data.template;
    this.cpu = data.cpu;
    this.memoryMb = data.memory_mb;
    this.diskMb = data.disk_mb;
    this.sizeBytes = data.size_bytes ?? null;
    this.createdAt = data.created_at;
    this.readyAt = data.ready_at ?? null;
    this.error = data.error ?? null;
    this.metadata = data.metadata;
    return this;
  }

  get #path(): string {
    return imagePath(this.id);
  }

  /** Reads the image again and updates this object. */
  async refresh(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<SandboxImageData>('GET', this.#path, options));
  }

  /**
   * Waits until the image leaves `creating`: `ready`, or `failed` with `error` saying why. No deadline of ours, and a
   * failed image is a result, not an exception. Aborting stops the waiting, not the save.
   */
  async wait(options: CallOptions = {}): Promise<this> {
    options.signal?.throwIfAborted();
    await whileCreating(this, options.signal);
    return this;
  }

  /** Deletes the image; its storage billing ends now. Sandboxes started from it keep running. */
  async delete(options: CallOptions = {}): Promise<this> {
    return this.#apply(await this.#api.json<SandboxImageData>('DELETE', this.#path, options));
  }
}

/** `keln.sandboxImages`. */
export class SandboxImages {
  readonly #api: Api;

  /** Made by `Keln`. */
  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * Saves a running sandbox's files (its whole disk, not its memory or processes) as an image, and waits until it is
   * `ready` or `failed`, with no deadline of ours. A failed image is returned, with `error` saying why. The sandbox keeps
   * running. Environment variables set through the API are not saved; files are.
   *
   * An abort ends the call at once. The caller then has no handle on the image, so it is deleted in the background: the
   * POST carries on without the signal and whatever it saved is deleted, so nothing is left billing.
   */
  async create(sandboxId: string, options: SandboxImageCreateOptions = {}): Promise<SandboxImage> {
    const { metadata, wait, idempotencyKey, signal } = options;
    signal?.throwIfAborted();
    const api = this.#api;
    const pending = api.json<SandboxImageData>('POST', `${sandboxPath(sandboxId)}/snapshot`, {
      json: { metadata },
      headers: { 'idempotency-key': idempotencyKey ?? newIdempotencyKey() },
    });
    const data = await untilAborted(pending, signal, () => {
      pending.then((saved) => api.send('DELETE', imagePath(saved.id))).catch(() => {});
    });
    const image = new SandboxImage(api, data);
    if (wait === false) return image;
    try {
      await whileCreating(image, signal);
    } catch (error) {
      const remove = image.delete().catch(() => {});
      if (!signal?.aborted) await remove;
      throw error;
    }
    return image;
  }

  async get(imageId: string, options: CallOptions = {}): Promise<SandboxImage> {
    return new SandboxImage(this.#api, await this.#api.json<SandboxImageData>('GET', imagePath(imageId), options));
  }

  /** Iterates the images, newest first, through every page. */
  async *list(options: SandboxImageListOptions = {}): AsyncGenerator<SandboxImage> {
    const { state, limit, signal } = options;
    const query = new URLSearchParams();
    if (state !== undefined) query.append('state', [state].flat().join(','));
    if (limit !== undefined) query.append('limit', String(limit));
    while (true) {
      const page = await this.#api.json<SandboxImageListData>('GET', '/v1/images', { query, signal });
      for (const data of page.data) yield new SandboxImage(this.#api, data);
      if (!page.has_more || !page.next_cursor) return;
      query.set('after', page.next_cursor);
    }
  }

  /**
   * Deletes an image; its storage billing ends now. Sandboxes started from it keep running. It answers the image
   * `deleted`, and after that the image is a `404 image_not_found`.
   */
  async delete(imageId: string, options: CallOptions = {}): Promise<SandboxImage> {
    return new SandboxImage(this.#api, await this.#api.json<SandboxImageData>('DELETE', imagePath(imageId), options));
  }
}
