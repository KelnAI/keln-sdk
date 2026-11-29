// Portions adapted from openai-node (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
/**
 * Uploads: what a call's `file` may be, and the multipart form it travels in (`keln.audio.transcriptions`,
 * `keln.images.edit`). Node 22 and later only, so the global `File`, `Blob` and `FormData` are used as they are. Every
 * upload is read into memory before it is sent, so a retry can send it again, and a call's signal stops that read.
 * Filenames are the last part of a path. A file can also go as a base64 data URL, for the JSON form of an image edit.
 */
import { untilAborted } from './util.js';

/** Text, binary content, or a Blob inside a file's parts. */
type BlobLikePart = string | ArrayBuffer | ArrayBufferView | Blob;
/** The parts a `File` is made of. The SDK builds without the DOM types, so it names them itself. */
type BlobPart = BlobLikePart;
/** A `File`'s type and modification time. */
type FilePropertyBag = { type?: string; lastModified?: number };

/**
 * What a call's `file` may be: a `File` or `Blob`, a fetch `Response`, or any async iterable of bytes, a Node
 * `fs.createReadStream(path)` among them. `toFile` makes a `File` from a `Buffer` or `Uint8Array`.
 */
export type Uploadable = File | Blob | Response | AsyncIterable<BlobLikePart>;

/** What `toFile` takes. A top-level string is left out, so a path is never mistaken for the file's contents. */
export type ToFileInput = File | Blob | Response | Exclude<BlobLikePart, string> | AsyncIterable<BlobLikePart>;

/** A `File`; a missing name becomes `unknown_file`. */
export function makeFile(fileBits: BlobPart[], fileName: string | undefined, options?: FilePropertyBag): File {
  // The runtime File takes every BlobPart; Node's declared constructor leaves ArrayBuffer out.
  return new File(fileBits as unknown as ConstructorParameters<typeof File>[0], fileName ?? 'unknown_file', options);
}

function basename(value: string): string | undefined {
  return value.split(/[\\/]/).pop() || undefined;
}

/** A filename from an object's `name`, `filename`, `url` or `path`, without its directories. */
export function getName(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as { name?: unknown; filename?: unknown; url?: unknown; path?: unknown };
  const text = (x: unknown): string | undefined => (x ? String(x) : undefined);
  const explicit = text(v.name) ?? text(v.filename);
  if (explicit !== undefined) return basename(explicit);
  const url = text(v.url);
  if (url !== undefined) {
    try {
      return basename(decodeURIComponent(new URL(url).pathname));
    } catch {
      return basename(url);
    }
  }
  const path = text(v.path);
  return path !== undefined ? basename(path) : undefined;
}

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function';

/** Whether `value` is a file to upload: a `File` or `Blob`, a fetch `Response`, or an async iterable of bytes. */
export function isUploadable(value: unknown): value is Uploadable {
  return value instanceof Blob || value instanceof Response || isAsyncIterable(value);
}

/**
 * The parts of `value`, an async iterable read to its end. An abort of `signal` throws its reason at once and ends
 * the iteration, so a stream that is read stops.
 */
async function getBytes(value: BlobLikePart | AsyncIterable<BlobLikePart>, signal?: AbortSignal): Promise<BlobPart[]> {
  if (typeof value === 'string' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob) {
    return [value as BlobPart];
  }
  if (isAsyncIterable(value)) {
    const iterator = value[Symbol.asyncIterator]();
    const parts: BlobPart[] = [];
    try {
      while (true) {
        const next = await untilAborted(iterator.next(), signal, () => {});
        if (next.done === true) return parts;
        parts.push(...(await getBytes(next.value, signal)));
      }
    } catch (error) {
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => {});
      throw error;
    }
  }
  const constructor = (value as { constructor?: { name?: string } } | null)?.constructor?.name;
  throw new TypeError(
    `A file's content must be a string, bytes, a Blob or an async iterable of them, not ${typeof value}${constructor ? ` (${constructor})` : ''}.`,
  );
}

/** A `Response`'s body as a `Blob`, typed by its `Content-Type`. An abort of `signal` throws its reason at once. */
async function blobOf(response: Response, signal: AbortSignal | undefined): Promise<Blob> {
  return await untilAborted(response.blob(), signal, () => {});
}

/** `toFile`, its reading stopped by an abort of `signal`. */
async function toFileUntil(
  value: ToFileInput | PromiseLike<ToFileInput>,
  name: string | null | undefined,
  options: FilePropertyBag | undefined,
  signal: AbortSignal | undefined,
): Promise<File> {
  const input = await value;
  if (input instanceof File) {
    if ((name == null || name === input.name) && (options?.type == null || options.type === input.type)) return input;
    return makeFile([input], name ?? input.name, { ...options, type: options?.type ?? input.type, lastModified: input.lastModified });
  }
  if (input instanceof Response) {
    const blob = await blobOf(input, signal);
    return makeFile([blob], name ?? getName(input), options?.type === undefined && blob.type ? { ...options, type: blob.type } : options);
  }
  const parts = await getBytes(input, signal);
  const typed = parts.find((p): p is Blob => p instanceof Blob && p.type !== '');
  return makeFile(parts, name ?? getName(input), options?.type === undefined && typed ? { ...options, type: typed.type } : options);
}

/**
 * Content as a `File`, buffered: a `File` comes back as it is unless renamed or retyped, a `Response` or `Blob` keeps
 * its type, and bytes or an async iterable of them become a file named `name`, else after the input's own name.
 */
export async function toFile(
  value: ToFileInput | PromiseLike<ToFileInput>,
  name?: string | null,
  options?: FilePropertyBag,
): Promise<File> {
  return await toFileUntil(value, name, options, undefined);
}

/**
 * One value into the form: a string, number or boolean as text, a file-like value as a file part, an array as
 * repeated `key[]` fields, an object as `key[name]` fields; `undefined` is left out, `null` refused.
 */
async function addFormValue(form: FormData, key: string, value: unknown, signal: AbortSignal | undefined): Promise<void> {
  if (value === undefined) return;
  if (value === null) {
    throw new TypeError(`"${key}" is null, and a form field can't be null: leave it out, or send the string 'null'.`);
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    form.append(key, String(value));
  } else if (value instanceof Response) {
    const blob = await blobOf(value, signal);
    form.append(key, makeFile([blob], getName(value), { type: blob.type }));
  } else if (value instanceof Blob) {
    const filename = getName(value);
    if (filename === undefined) form.append(key, value);
    else form.append(key, value, filename);
  } else if (isAsyncIterable(value)) {
    form.append(key, makeFile(await getBytes(value as AsyncIterable<BlobLikePart>, signal), getName(value)));
  } else if (Array.isArray(value)) {
    for (const entry of value) await addFormValue(form, `${key}[]`, entry, signal);
  } else if (typeof value === 'object') {
    for (const [name, prop] of Object.entries(value)) await addFormValue(form, `${key}[${name}]`, prop, signal);
  } else {
    throw new TypeError(
      `"${key}" is ${typeof value}: a form field takes a string, number, boolean, object, array, File or Blob.`,
    );
  }
}

/** A request body as `FormData`, its fields in the body's order. An abort of `signal` stops reading its files. */
export async function createForm(body: Record<string, unknown>, signal?: AbortSignal): Promise<FormData> {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) await addFormValue(form, key, value, signal);
  return form;
}

/**
 * A file as a base64 data URL, read whole and typed as its multipart part would be: the file's own type, else
 * `application/octet-stream`. The API reads an image's real type from its bytes. An abort of `signal` stops the read.
 */
export async function toDataUrl(value: Uploadable, signal?: AbortSignal): Promise<string> {
  const file = await toFileUntil(value, undefined, undefined, signal);
  const base64 = Buffer.from(await untilAborted(file.arrayBuffer(), signal, () => {})).toString('base64');
  return `data:${file.type || 'application/octet-stream'};base64,${base64}`;
}
