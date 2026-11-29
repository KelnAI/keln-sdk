import type { Api } from './api.js';
import type {
  CallOptions,
  FileEntry,
  FileEntryData,
  FileStat,
  FileStatData,
  FileWritten,
  FileWrittenData,
  ListData,
} from './types.js';
import { sandboxPath, utf8Decoder } from './util.js';

/** What `files.write` takes: bytes, text (sent as UTF-8), or a stream of any size, which a Node stream also is. */
export type FileData = Uint8Array | string | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

function fileStat(raw: FileStatData): FileStat {
  const { object, path, type } = raw;
  return { object, path, type, size: raw.size ?? null, modifiedAt: raw.modified_at ?? null, raw };
}

function fileEntry(raw: FileEntryData): FileEntry {
  const { name, path, type } = raw;
  return { name, path, type, size: raw.size ?? null, modifiedAt: raw.modified_at ?? null, raw };
}

/** An upload's body, and `stop`, which ends the caller's stream when the write fails. */
type Upload = { body: Uint8Array | ReadableStream<Uint8Array>; stop: (reason: unknown) => void };

/**
 * `data` as the body of a write. A stream goes through a reader the SDK holds, so a failed write can cancel it even
 * while `fetch` still holds the body: the caller's stream then ends, and a file it reads from closes.
 */
function uploadBody(data: FileData): Upload {
  if (typeof data === 'string') return { body: new TextEncoder().encode(data), stop: () => {} };
  if (data instanceof Uint8Array) return { body: data, stop: () => {} };
  const reader = (data instanceof ReadableStream ? data : ReadableStream.from(data)).getReader();
  // A Node stream closes its file only when destroyed, and one that never delivered a chunk is not ended by a cancel.
  const node = data as { destroy?: unknown };
  const destroy = typeof node.destroy === 'function' ? (node.destroy as () => void).bind(data) : undefined;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read();
      try {
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch {
        // The body was cancelled meanwhile: nothing more goes out.
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
  const stop = (reason: unknown): void => {
    reader.cancel(reason).catch(() => {});
    try {
      destroy?.();
    } catch {
      // Already ended.
    }
  };
  return { body, stop };
}

/** The files of one sandbox: `sandbox.files`. Paths are absolute. */
export class Files {
  readonly #api: Api;
  readonly #path: string;

  /** Made by `Sandbox`. */
  constructor(api: Api, sandboxId: string) {
    this.#api = api;
    this.#path = `${sandboxPath(sandboxId)}/files`;
  }

  /** The file's bytes. */
  async read(path: string, options: CallOptions = {}): Promise<Uint8Array> {
    return await this.#api.request('GET', this.#path, { ...options, query: { path } }, async (response) => {
      return new Uint8Array(await response.arrayBuffer());
    });
  }

  /** The file, decoded as UTF-8. */
  async readText(path: string, options: CallOptions = {}): Promise<string> {
    return utf8Decoder().decode(await this.read(path, options));
  }

  /** Iterates the chunks of a large file as they arrive. */
  async *stream(path: string, options: CallOptions = {}): AsyncGenerator<Uint8Array> {
    const response = await this.#api.request('GET', this.#path, { ...options, query: { path } });
    if (response.body === null) return;
    try {
      for await (const chunk of response.body) yield chunk;
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      throw this.#api.connectionError(error);
    }
  }

  /**
   * Writes a file, replacing one that exists. `data` is sent as it comes, with no limit on its size. A write that
   * fails, before or during the upload, cancels a stream `data`, so a file it reads from closes.
   */
  async write(path: string, data: FileData, options: CallOptions = {}): Promise<FileWritten> {
    const upload = uploadBody(data);
    try {
      const raw = await this.#api.json<FileWrittenData>('PUT', this.#path, {
        ...options,
        query: { path },
        body: upload.body,
        headers: { 'content-type': 'application/octet-stream' },
      });
      return { object: raw.object, path: raw.path, size: raw.size, raw };
    } catch (error) {
      upload.stop(error);
      throw error;
    }
  }

  /** A directory's entries. */
  async list(path: string, options: CallOptions = {}): Promise<FileEntry[]> {
    const url = `${this.#path}/list`;
    const page = await this.#api.json<ListData<FileEntryData>>('GET', url, { ...options, query: { path } });
    return page.data.map(fileEntry);
  }

  /** What is at `path`, following symbolic links. */
  async stat(path: string, options: CallOptions = {}): Promise<FileStat> {
    return fileStat(await this.#api.json<FileStatData>('GET', `${this.#path}/stat`, { ...options, query: { path } }));
  }

  /** Deletes a file or a symbolic link. A directory is a `409 is_a_directory`: delete it with a command. */
  async delete(path: string, options: CallOptions = {}): Promise<void> {
    await this.#api.send('DELETE', this.#path, { ...options, query: { path } });
  }

  /** Makes a directory and any missing parents. An existing directory is answered as it is. */
  async mkdir(path: string, options: CallOptions = {}): Promise<FileStat> {
    return fileStat(await this.#api.json<FileStatData>('POST', `${this.#path}/mkdir`, { ...options, json: { path } }));
  }

  /** Moves or renames `from` to `to`, the new path itself. An existing `to` is a `409 path_exists` unless `overwrite`. */
  async move(from: string, to: string, options: CallOptions & { overwrite?: boolean } = {}): Promise<FileStat> {
    const { overwrite, signal } = options;
    const json = { from, to, overwrite };
    return fileStat(await this.#api.json<FileStatData>('POST', `${this.#path}/move`, { json, signal }));
  }
}
