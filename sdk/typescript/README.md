# @keln.ai/sdk

The Keln SDK for TypeScript. With it you can:

- call Keln's models: chat completions, responses, embeddings, rerank, decisions, transcriptions, speech and images;
- run code in a sandbox: start one, run commands with streamed output, read and write files, open a terminal, save
  the sandbox as an image, and stop it;
- search the web and read pages.

It needs Node.js 22 or newer, and it is published as an ES module. Use it in server-side code, not in a browser: code
that runs in a browser would expose your API key to everyone who opens the page.

## Install

```bash
npm install @keln.ai/sdk
```

## Quickstart

Set the `KELN_API_KEY` environment variable to your Keln API key.

```ts
import { Keln } from '@keln.ai/sdk';

const keln = new Keln();
const sandbox = await keln.sandboxes.create({ timeoutS: 600 });
const result = await sandbox.commands.run('echo hi');
console.log(result.stdout, result.exitCode);
await sandbox.delete();
```

A sandbox declared with `await using` is deleted automatically when its block ends:

```ts
await using sandbox = await keln.sandboxes.create();
```

## The client

`new Keln(options)` accepts these options:

| Option | Default | What it does |
|---|---|---|
| `apiKey` | The `KELN_API_KEY` environment variable | Your API key. Without a key, the constructor throws `KelnError`. |
| `baseUrl` | `KELN_SANDBOX_URL`, then `https://sandbox.keln.ai` | The address of the Sandbox API. It must be an `http` or `https` URL; anything else throws `KelnError`. |
| `apiUrl` | `KELN_API_URL`, then `https://api.keln.ai` | The address of inference and `keln.web`. It must be an `http` or `https` URL. |
| `fetch` | The global `fetch` | A `fetch` that every HTTP request goes through. Use it for tests and proxies. Terminal sockets do not use it: they connect to `baseUrl` directly. |
| `maxRetries` | 2 on api.keln.ai, 5 for sandboxes | How many times a failed call is sent again. See *Retries and streams*. |
| `streamIdleTimeoutMs` | 45000 | How many milliseconds an event stream may stay silent before the SDK treats it as interrupted. `0` turns the check off. |
| `maxReattachAttempts` | 5 | How many times in a row the SDK may reattach to a stream and receive nothing before the stream fails. |

## Inference

Each inference endpoint accepts a request format that existing tools already use, so code written for those tools
keeps working after you switch to the Keln client:

- Chat completions, responses, embeddings, transcriptions, speech and images accept the same request body as the
  OpenAI SDK.
- Rerank accepts the request format of Cohere's rerank API, which RAG libraries also use.
- Decisions accept the System One request format, which decision models use. The TypeSafe SDK sends the same format.

Any other field you put in the body reaches the API unchanged. The optional second argument of a call takes `signal`,
`timeout` (milliseconds for the whole call), `headers` and `query`.

### Chat completions

```ts
const completion = await keln.chat.completions.create({
  model: 'moonshotai/kimi-k3.1-pro',
  messages: [{ role: 'user', content: 'Capital of France?' }],
  temperature: 0.2,
});
console.log(completion.choices[0]?.message.content, completion.usage?.cost, completion._request_id);
```

To stream the answer, pass `stream: true` and read the chunks as they arrive:

```ts
const stream = await keln.chat.completions.create({ model: 'moonshotai/kimi-k3.1-pro', messages, stream: true });
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? '');
```

Keln adds four fields of its own to chat completions. All four are typed:

- `reasoning_effort`: how deeply the model thinks. With `none`, the model answers without thinking.
- `service_tier`: the mode, `lite` or `standard`.
- `web_search_options`: turns web search on. `{}` uses the defaults.
- `code_execution`: the limits of code execution. A `code_interpreter` or `shell` tool in `tools` turns code
  execution on.

When a request uses web search or code execution, the answer's `usage` shows what they billed, in
`web_search_requests` and `code_execution_seconds`.

### Responses

```ts
const response = await keln.responses.create({ model: 'moonshotai/kimi-k3.1-pro', input: 'Capital of France?' });
```

On responses, `reasoning: { effort }` and `service_tier` work the same way as `reasoning_effort` and `service_tier`
do on chat completions.

### Embeddings

```ts
const vectors = await keln.embeddings.create({
  model: 'qwen/qwen3-embedding-8b',
  input: ['first text', 'second text'],
});
```

If you don't pass `encoding_format`, the SDK asks the API for base64, which is a quarter of the size, and gives you
the embeddings as numbers. The OpenAI SDK does the same. If you do pass `encoding_format`, you get the embeddings in
the form the API sent them.

### Rerank

```ts
const ranked = await keln.rerank.create({
  model: 'qwen/qwen3-reranker-8b',
  query: 'capital of France',
  documents: ['Berlin is in Germany.', 'Paris is in France.'],
  top_n: 1,
});
```

### Decisions

A decision model answers typed `questions` about a shared `state`.

```ts
const decision = await keln.decisions.create({
  model: 'typesafe/jev-1.14',
  state: 'I was charged twice and want a refund.',
  questions: { refund: { type: 'noul', instructions: 'Is the customer asking for money back?' } },
});
```

### Transcriptions

```ts
const transcript = await keln.audio.transcriptions.create({
  model: 'microsoft/mai-transcribe-2',
  file: fs.createReadStream('meeting.wav'),
});
console.log(transcript.text, transcript.usage?.seconds);
```

To get subtitles, ask for the `srt` format:

```ts
const subtitles = await keln.audio.transcriptions.create({
  model: 'microsoft/mai-transcribe-2',
  file: await toFile(buffer, 'meeting.wav'),
  response_format: 'srt',
});
```

`file` can be a `File`, a `Blob`, a fetch `Response` or a stream such as `fs.createReadStream(path)`. `toFile` makes
a `File` from a `Buffer` or a `Uint8Array`. The SDK sends the file as multipart, the way the OpenAI SDK does, and
sends an array as repeated `name[]` fields.

An answer in the `text`, `srt` or `vtt` format is a string. `diarize: true` adds the speakers to a `verbose_json`
answer.

### Speech

```ts
const speech = await keln.audio.speech.create({
  model: 'google/gemini-3.8-flash-tts',
  input: 'Hello from Keln.',
  voice: 'Kore',
});
await fs.promises.writeFile('hello.mp3', speech.content);
console.log(speech.usage.seconds, speech.usage.cost);
```

The answer has:

- `content`: the audio as a `Uint8Array`. It is MP3 unless `response_format` asks for `opus`, `flac`, `wav` or `pcm`.
- `arrayBuffer()`: the same method that the OpenAI SDK's answer has.
- `usage`: taken from the answer's headers, with `prompt_tokens`, `completion_tokens`, `cost` and `seconds`.

`voice` is one of the model's own voices, which `GET /v1/models` lists as `supported_voices`. For a conversation,
`input` can be a list of turns, each with its own `voice` and `instructions`.

### Image generation and editing

```ts
const picture = await keln.images.generate({
  model: 'google/gemini-nano-banana-2.1',
  prompt: 'A lighthouse on a cliff at dawn, watercolor.',
  aspect_ratio: '16:9',
});
await fs.promises.writeFile('lighthouse.png', Buffer.from(picture.data[0]!.b64_json, 'base64'));
console.log(picture.size, picture.usage?.cost);
```

To edit, pass one image or an array of images together with a prompt:

```ts
const edited = await keln.images.edit({
  model: 'google/gemini-nano-banana-2.1',
  image: [fs.createReadStream('room.png'), fs.createReadStream('lamp.png')],
  prompt: 'Put the lamp from the second picture on the desk in the first. Keep everything else as it is.',
});
```

The answer has the same shape as OpenAI's image answer:

- `data[0].b64_json` is the picture as base64, with its `media_type`.
- `size` and `output_format` describe the picture.
- `usage` has the tokens and the `cost`.

To choose a size, pass `size` (as `WIDTHxHEIGHT`, or as a resolution such as `2K`), or pass `aspect_ratio` and
`resolution`. `GET /v1/models` lists each image model's sizes in `supported_parameters`. An edit with no `size`,
`aspect_ratio` or `resolution` keeps the shape of your picture.

An image you pass to an edit is a file or a string:

- A file can be any of the kinds a transcription's `file` accepts. It is sent as multipart, the way the OpenAI SDK
  sends it.
- A string is a link: an https link or a base64 data URL. An edit that has a link is sent as JSON, and any file next
  to the link is sent as a data URL.

With `stream: true`, the answer is a single event with the same fields: `image_generation.completed`, or
`image_edit.completed` for an edit.

If the model's filter blocks a request, the SDK throws `BadRequestError` with the code `moderation_blocked`. The
error's body says what was blocked: the prompt (`input`) or the picture (`output`). The SDK does not send a blocked
request again, so change the prompt first.

```ts
try {
  await keln.images.generate({ model: 'google/gemini-nano-banana-2.1', prompt });
} catch (error) {
  if (!(error instanceof BadRequestError) || error.code !== 'moderation_blocked') throw error;
  const stage = JSON.parse(error.body).error.moderation_details.moderation_stage;
}
```

### Models

```ts
for await (const model of keln.models.list()) console.log(model.id, model.context_length, model.pricing.prompt);
```

`keln.models.list()` calls `GET /v1/models` and returns every model a request can name. Await it and read `data`, or
loop over it with `for await`. Each model has an `id`, `context_length`, `pricing`, `input_modalities` and
`output_modalities`. Some models also have `reasoning`, `supported_voices` or `supported_parameters`.

### The request id

`_request_id` on an answer is the API's id for the request. Quote it when you contact support. `JSON.stringify`
leaves it out.

### Response headers

Every call returns an `ApiPromise`, as the OpenAI SDK does. Await it to get the answer, or call `withResponse()` to
get the answer together with its HTTP response. The response's headers say how Keln served the call.

```ts
const { data: completion, response } = await keln.chat.completions
  .create({ model: 'moonshotai/kimi-k3.1-pro', messages, service_tier: 'lite' })
  .withResponse();
console.log(response.headers.get('x-keln-mode'), response.headers.get('x-ratelimit-remaining-requests'));
```

| Header | What it says |
| --- | --- |
| `x-keln-mode` | The mode the request ran in: `standard` or `lite` |
| `x-keln-lite-fallback` | Why a lite request ran in standard mode |
| `x-keln-inert-params` | The fields Keln accepted and did not act on |
| `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests` | The key's allowance |

### Streaming

`stream: true` returns a `Stream`. A chat stream gives you chunks. A responses or image stream gives you events. If
you stop reading early, the connection closes. To close it from outside the loop, call `stream.controller.abort()`.

A chat stream that Keln could not finish ends with a `stream_interrupted` chunk. The SDK then throws `KelnApiError`
with that `code`, after it has given you the text that arrived. Retrying is safe, and only the tokens that were
delivered are billed.

A Responses stream passes its `error` and `response.failed` events through for you to read.

## Sandboxes

| Call | What it does |
|---|---|
| `keln.sandboxes.create(options)` | Starts a sandbox and waits until it is running. The call has no deadline of its own. It takes `template` or `image`, `cpu`, `memoryMb`, `timeoutS`, `env`, `metadata` and `network`. Pass `wait: false` to return at once. Pass `idempotencyKey` to use your own key instead of the generated one. |
| `keln.sandboxes.get(id)` | Reads a sandbox. This works for a stopped sandbox too. |
| `keln.sandboxes.list(options)` | Iterates over every page of sandboxes, newest first. It takes `metadata`, `state` and `limit`, which is the page size. |
| `keln.templates.list()` | Lists the templates with their default sizes. |
| `sandbox.refresh()` | Reads the sandbox again and updates the object. |
| `sandbox.update({ network, ports })` | Replaces the network policy, the open ports, or both. |
| `sandbox.setTimeout(seconds)` | Sets the expiry to `seconds` from now. |
| `sandbox.pause()` | Pauses the sandbox and keeps its memory, processes and files. Billing stops. |
| `sandbox.resume({ timeoutS })` | Resumes a paused sandbox and waits until it is running. |
| `sandbox.snapshot(options)` | Saves the sandbox's files as an image. See *Images*. |
| `sandbox.delete()` | Stops the sandbox and deletes its contents. Deleting a stopped sandbox changes nothing. |

### A sandbox's fields

A sandbox has the API's fields in camelCase: `id`, `state`, `image`, `memoryMb`, `expiresAt`, `endReason`, `ports`,
`portToken` and the rest. `raw` holds the object exactly as the API sent it, so a field that the API adds later is
available through `raw`. A state that the API adds later arrives as a plain string. `Command`, `Terminal` and
`SandboxImage` objects work the same way.

### When `create` does not finish

`create` throws `KelnError` with the code `sandbox_not_running` when the sandbox stops instead of reaching `running`.
If `create` throws, or you abort it, it stops the sandbox first, because you have no other way to reach that sandbox.

## Images

An image is a saved copy of a running sandbox's files: its whole disk, but not its memory or its processes. New
sandboxes can start from an image. Images bill by size per GB-month while they are stored. Sandbox images are at
`keln.sandboxImages`, because `keln.images` is image generation.

```ts
await sandbox.commands.run('make setup', { cwd: '/home/user/app' });
const image = await sandbox.snapshot({ metadata: { app: 'reports' } });
const copy = await keln.sandboxes.create({ image: image.id });
```

| Call | What it does |
|---|---|
| `sandbox.snapshot(options)` | Saves the sandbox's files as an image and waits until the image is `ready` or `failed`. The call has no deadline of its own. It takes `metadata`. Pass `wait: false` to return at once. Pass `idempotencyKey` to use your own key instead of the generated one. |
| `keln.sandboxImages.create(sandboxId, options)` | Does the same, given the sandbox's id. |
| `keln.sandboxImages.get(id)` | Reads an image. |
| `keln.sandboxImages.list(options)` | Iterates over every page of images, newest first. It takes `state` and `limit`, which is the page size. Without `state`, it lists the images that are `creating`, `ready` or `failed`. |
| `keln.sandboxImages.delete(id)`, `image.delete()` | Deletes an image. Its storage billing ends. Sandboxes that started from it keep running. |
| `image.refresh()` | Reads the image again and updates the object. |
| `image.wait()` | Waits until the image leaves `creating`. |
| `keln.sandboxes.create({ image })` | Starts a sandbox from an image that is `ready`. The sandbox gets the image's size unless you pass `cpu` or `memoryMb`. |

### An image's fields

An image has the API's fields in camelCase: `id`, `state`, `sandboxId`, `template`, `cpu`, `memoryMb`, `sizeBytes`,
`readyAt`, `error`, `metadata` and the rest, plus `raw`.

A failed image is a result, not an exception. Its `state` is `failed`, and its `error` says why, with a `code` such as
`snapshot_failed`.

If the wait in `snapshot` fails, or you abort it, `snapshot` deletes the image, because the call never returned it to
you. Nothing is left that bills.

### Rules for saving an image

- The sandbox keeps running while it is saved, and it bills as usual.
- Files are saved. Environment variables set through the API are not.
- A sandbox saves one image at a time. A second save at the same time is a `409 snapshot_in_progress`.
- A sandbox can't be paused while it is being saved, and a paused sandbox can't be saved: that is a
  `409 sandbox_not_running`.
- A workspace holds at most 20 images that are `creating` or `ready`. One more is a `429 image_limit`: delete an
  image to make room. The SDK retries this 429 like any other 429, so the call throws once the retries run out.
- Starting a sandbox from an image that isn't `ready` is a `409 image_not_ready`.
- After a delete, the image is a `404 image_not_found`. If a delete is sent again because its first answer was lost,
  the second one throws that 404 even though the image is gone.

## Commands

A command given as a string runs through `bash -lc`. A command given as an array runs the program directly.

```ts
const result = await sandbox.commands.run('make test', {
  cwd: '/home/user/app',
  env: { CI: '1' },
  timeoutS: 300,
  onStdout: (text) => process.stdout.write(text),
});
console.log(result.exitCode, result.stderr);

await sandbox.commands.run(['ls', '-l', '/tmp']);
```

### Run a command and wait for it

`run` waits for the command to exit and returns `{ id, exitCode, stdout, stderr, exitSignal, oomKilled }`. A non-zero
exit code is a result, not an exception.

### Read a command's events as they arrive

```ts
for await (const event of sandbox.commands.stream('make test')) {
  if (event.type === 'stdout') process.stdout.write(event.data); // bytes
  if (event.type === 'exit') console.log(event.exitCode);
}
```

The events are `started`, `stdout`, `stderr` and `exit`. An event type that the API adds later also comes through,
with its name in `type` and its data in `raw`. If you stop iterating, the command keeps running.

### Run a command in the background

`start` runs a command in the background and returns at once:

```ts
const command = await sandbox.commands.start('cat', { stdin: true });
await command.write('hello\n');
await command.closeStdin();
const { stdout } = await command.wait();
```

### All command calls

| Call | What it does |
|---|---|
| `sandbox.commands.run(cmd, options)` | Runs a command until it exits. It takes `cwd`, `env`, `user`, `timeoutS`, `stdin`, `idempotencyKey`, `onStdout` and `onStderr`. |
| `sandbox.commands.stream(cmd, options)` | Runs a command and iterates over its events. |
| `sandbox.commands.start(cmd, options)` | Starts a command in the background and returns a `Command`. |
| `sandbox.commands.get(id)`, `.list()` | Finds commands, both running and exited. |
| `command.wait(options)` | Waits for the command to exit and returns the result. It takes `onStdout` and `onStderr`. |
| `command.events({ lastEventId })` | Iterates over the events from the start, or from after `lastEventId`. |
| `command.refresh()` | Reads the command again and updates the object. |
| `command.kill()`, `command.signal(signal)` | Sends SIGKILL, or sends a signal given by name or number. |
| `command.write(data)`, `command.closeStdin()` | Writes to the command's stdin, or closes it. |

`timeoutS` is enforced by the API: the API kills the command after it has run for that many seconds.

The API calls the signal that ended a command `signal`. The SDK calls it `command.exitSignal`, because
`command.signal()` is the method that sends a signal.

## Files

All paths are absolute.

```ts
await sandbox.files.write('/home/user/data.bin', bytes);
await sandbox.files.write('/home/user/note.txt', 'hello');
await sandbox.files.write('/home/user/big.tar', createReadStream('big.tar'));

const bytes = await sandbox.files.read('/home/user/data.bin');
const text = await sandbox.files.readText('/home/user/note.txt');
for await (const chunk of sandbox.files.stream('/home/user/big.tar')) process.stdout.write(chunk);
```

| Call | What it does |
|---|---|
| `sandbox.files.read(path)`, `.readText(path)` | Returns the file's bytes, or its text decoded as UTF-8. |
| `sandbox.files.stream(path)` | Iterates over the chunks of a large file. |
| `sandbox.files.write(path, data)` | Writes a file of any size. `data` can be bytes, text or a stream. If the write fails, the SDK cancels the stream, so a file that the stream reads from is closed. |
| `sandbox.files.list(path)`, `.stat(path)` | Returns a directory's entries, or the entry at a path. |
| `sandbox.files.delete(path)` | Deletes a file or a link. Deleting a directory is a `409 is_a_directory`: delete a directory with a command instead. |
| `sandbox.files.mkdir(path)` | Creates a directory and its parents. |
| `sandbox.files.move(from, to, { overwrite })` | Moves or renames a file. `to` is the full new path. |

## Terminals

```ts
const terminal = await sandbox.terminals.create({ command: 'python3', cols: 100, rows: 30 });
const socket = await terminal.attach();
await socket.send('print(6 * 7)\nexit()\n');
for await (const chunk of socket) process.stdout.write(chunk);
console.log(socket.exitCode);
```

| Call | What it does |
|---|---|
| `sandbox.terminals.create(options)` | Starts a program on a pseudo-terminal. It takes `command`, `argv`, `cwd`, `env`, `cols` and `rows`. Without `command` or `argv`, it runs a login shell. |
| `sandbox.terminals.list()`, `.get(id)` | Finds terminals. |
| `terminal.attach()` | Opens a `TerminalSocket`. |
| `terminal.resize(cols, rows)`, `.refresh()`, `.kill()` | Resizes the terminal, reads it again, or ends its program. |
| `socket.send(data)`, `socket.resize(cols, rows)` | Sends input, or resizes the terminal. |
| `for await (const chunk of socket)` | Iterates over the output bytes until the program exits. |
| `socket.exitCode` | The program's exit code, once the socket has ended. |
| `socket.close()` | Closes the socket. The program keeps running. |

If the socket's connection is lost before the program exits, the iteration throws `KelnConnectionError`. The program
may still be running, so call `terminal.attach()` again to continue. A socket receives the output written while it is
attached.

## Web

`keln.web` searches the web and reads pages directly, without a model. These calls go to `https://api.keln.ai` and
bill per call.

```ts
const found = await keln.web.search('gpu spot prices', { maxResults: 5, allowedDomains: ['aws.amazon.com'] });
for (const page of found.results) console.log(page.url, page.published, page.title);

const pages = await keln.web.fetch(['https://example.com/a', 'https://example.com/b'], { query: 'pricing table' });
console.log(pages.results[0]?.content, pages.failed, pages.usage.cost);
```

- `maxAgeHours` on a search keeps only pages the search engine read within that many hours. Use it for data that
  changes. It returns fewer results.
- `query` on a fetch returns the passages that are relevant to the query, instead of the start of each page.
- `maxChars` on a fetch cuts each page to that length.
- A URL that could not be read is listed in `failed`. That is not an error, and a call where every URL failed bills
  nothing.

## Errors

Every error is a subclass of `KelnError`. To decide what to do with an error, check its `code`. Messages are meant
for people to read.

```ts
import { KelnApiError } from '@keln.ai/sdk';

try {
  await sandbox.files.read('/no/such/file');
} catch (error) {
  if (error instanceof KelnApiError && error.code === 'file_not_found') {
    // ...
  } else {
    throw error;
  }
}
```

### `KelnApiError`

The API answered with an error: a non-2xx status, or an error event on a stream. The error has `status`, `code`,
`type`, `param`, `message`, `retryAfter`, `requestId`, `headers` and `body`, which is the whole body as received. An
error on a stream has no `status`.

A non-2xx answer throws the subclass named for its status, as the OpenAI SDK does:

| Status | Error |
|---|---|
| 400 | `BadRequestError` |
| 401 | `AuthenticationError` |
| 403 | `PermissionDeniedError` |
| 404 | `NotFoundError` |
| 409 | `ConflictError` |
| 422 | `UnprocessableEntityError` |
| 429 | `RateLimitError` |
| 5xx | `InternalServerError` |

### `KelnConnectionError`

The SDK could not reach the API, or an answer ended before it was complete. `cause` holds the underlying error.

### `KelnTimeoutError`

An inference or web call ran past its `timeout`.

The API key never appears in an exception, a log or a `toString`.

## Retries and streams

### Inference and web calls

Calls on api.keln.ai retry exactly as the OpenAI SDK does:

- The SDK sends a call again after a transport failure, a `408`, a `409`, a `429` or any `5xx`, up to `maxRetries`
  times. The default is 2.
- It waits as long as `retry-after-ms` or `Retry-After` asks, when that is up to 60 seconds. Otherwise it waits 0.5
  seconds, doubling up to 8 seconds, minus a random part of up to a quarter.
- `x-should-retry: true` or `false` from the server overrides everything else.
- Each try carries its number in `x-keln-retry-count`.
- A stream is retried until its answer starts, and never after that.

### Sandbox calls

On the Sandbox API, the SDK retries transport failures, `429`, `502` and `503` with backoff, up to `maxRetries` times
(default 5), and it waits as long as `Retry-After` says. It retries only calls that are safe to repeat: reads, deletes,
and every POST that carries an `Idempotency-Key`. Every other failure throws at once.

A `409 idempotency_key_in_use` means the first request with that key is still running. The SDK waits for that first
request to end, for as long as `Retry-After` says or with the same backoff. These waits do not count against
`maxRetries`.

### Idempotency keys

`create`, `snapshot`, `run`, `stream` and `start` each send a generated `Idempotency-Key`, so a retry never starts a
second sandbox, saves a second image or runs a command twice. If you pass your own `idempotencyKey`, the SDK uses it
instead.

### Event streams

If an event stream is interrupted, or stays silent longer than `streamIdleTimeoutMs`, the SDK reattaches from the last
event with `Last-Event-ID`, so no event is lost or repeated. If the SDK reattaches `maxReattachAttempts` times in a
row and receives nothing at all, not even a ping, it throws `KelnConnectionError`.

An `error` event ends the stream and throws. The command itself may still be running. Once the command has an id, an
error from its stream carries `commandId`, and `sandbox.commands.get(commandId)` reaches the command again.

## Cancellation

Every call takes an `AbortSignal`. An abort ends the call at once, with the signal's reason.

```ts
await sandbox.commands.run('sleep 1000', { signal: AbortSignal.timeout(5000) });
```

On the Sandbox API, the signal is the only deadline. An inference or web call also takes `timeout`. The SDK sets no
limit of its own on output, file size or wait time.

An abort stops the waiting, not the command. To stop a command, use `sandbox.commands.start()` and `command.kill()`.

The signal you pass to `terminal.attach()` stays with the socket, so aborting it later ends the socket.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
