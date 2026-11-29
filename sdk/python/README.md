# keln-sdk

The Keln SDK for Python. With it you can:

- call Keln's models: chat completions, responses, embeddings, rerank, decisions, transcriptions, speech and images;
- run code in a sandbox: start one, run commands with streamed output, read and write files, open a terminal, save
  the sandbox as an image, and stop it;
- search the web and read pages.

It has two clients with the same methods: `Keln` for regular synchronous code, and `AsyncKeln` for async code, where
you `await` each call.

It needs Python 3.11 or newer. The package to install is `keln-sdk`, and the module to import is `keln`.

## Install

```bash
pip install keln-sdk
```

## Quickstart

Set the `KELN_API_KEY` environment variable to your Keln API key.

```python
from keln import Keln

keln = Keln()
sandbox = keln.sandboxes.create(timeout_s=600)
result = sandbox.commands.run("echo hi")
print(result.stdout, result.exit_code)
sandbox.delete()
```

The same with `AsyncKeln`:

```python
import asyncio

from keln import AsyncKeln


async def main() -> None:
    async with AsyncKeln() as keln:
        sandbox = await keln.sandboxes.create(timeout_s=600)
        result = await sandbox.commands.run("echo hi")
        print(result.stdout, result.exit_code)
        await sandbox.delete()


asyncio.run(main())
```

A sandbox created in a `with` block is stopped automatically when the block ends, even if the code inside fails:

```python
with keln.sandboxes.create() as sandbox:
    ...

async with await keln.sandboxes.create() as sandbox:
    ...
```

The rest of this page uses `Keln`. With `AsyncKeln`, put `await` before each call. The calls that you loop over are
the exception: use `async for` with them, without `await`. They are `sandboxes.list`, `sandbox_images.list`,
`commands.stream`, `command.events`, `files.stream` and a terminal socket.

## The client

`Keln(...)` and `AsyncKeln(...)` accept these arguments:

| Argument | Default | What it does |
|---|---|---|
| `api_key` | The `KELN_API_KEY` environment variable | Your API key. Without a key, the constructor raises `KelnError`. |
| `base_url` | `KELN_SANDBOX_URL`, then `https://sandbox.keln.ai` | The address of the Sandbox API. |
| `api_url` | `KELN_API_URL`, then `https://api.keln.ai` | The address of inference and `keln.web`. |
| `transport` | None | An `httpx2` transport that every HTTP request goes through. Use it for tests and proxies. Terminal sockets do not use it: they connect to `base_url` directly. |
| `timeout` | None | The default `timeout` for every call. |
| `max_retries` | 2 on api.keln.ai, 5 for sandboxes | How many times a failed call is sent again. See *Retries and streams*. |
| `stream_idle_timeout` | 45 | How many seconds an event stream may stay silent before the SDK treats it as interrupted. The wait for a stream to open does not count. `None` turns the check off. |
| `max_reattach_attempts` | 5 | How many times in a row the SDK may reattach to a stream and receive nothing before the stream fails. |

Close a client with `close()`, or use it in a `with` block. Use one `AsyncKeln` per event loop.

## Inference

Each inference endpoint accepts a request format that existing tools already use, so code written for those tools
keeps working after you switch to the Keln client:

- Chat completions, responses, embeddings, transcriptions, speech and images accept the same arguments as the OpenAI
  SDK.
- Rerank accepts the request format of Cohere's rerank API, which RAG libraries also use.
- Decisions accept the System One request format, which decision models use. The TypeSafe SDK sends the same format.

You can pass any other field of a request as a keyword argument, and the SDK sends it to the API unchanged.
`extra_body`, `extra_headers` and `extra_query` are sent the same way. Every call also accepts `timeout`.

### Chat completions

```python
completion = keln.chat.completions.create(
    model="moonshotai/kimi-k3.1-pro",
    messages=[{"role": "user", "content": "Capital of France?"}],
    temperature=0.2,
)
print(completion.choices[0].message.content, completion.usage.cost, completion._request_id)
```

To stream the answer, pass `stream=True` and read the chunks as they arrive:

```python
for chunk in keln.chat.completions.create(model="moonshotai/kimi-k3.1-pro", messages=[...], stream=True):
    print(chunk.choices[0].delta.content or "", end="")
```

Keln adds four fields of its own to chat completions. Each one is a named argument:

- `reasoning_effort`: how deeply the model thinks. With `none`, the model answers without thinking.
- `service_tier`: the mode, `lite` or `standard`.
- `web_search_options`: turns web search on. `{}` uses the defaults.
- `code_execution`: the limits of code execution. A `code_interpreter` or `shell` tool in `tools` turns code
  execution on.

When a request uses web search or code execution, the answer's `usage` shows what they billed, in
`web_search_requests` and `code_execution_seconds`.

### Responses

```python
response = keln.responses.create(model="moonshotai/kimi-k3.1-pro", input="Capital of France?")
```

On responses, `reasoning={"effort": ...}` and `service_tier` work the same way as `reasoning_effort` and
`service_tier` do on chat completions.

### Embeddings

```python
vectors = keln.embeddings.create(model="qwen/qwen3-embedding-8b", input=["first text", "second text"])
print(len(vectors.data[0].embedding))
```

If you don't pass `encoding_format`, the SDK asks the API for base64, which is a quarter of the size, and gives you
the embeddings as floats. The OpenAI SDK does the same. If you do pass `encoding_format`, you get the embeddings in
the form the API sent them.

### Rerank

```python
ranked = keln.rerank.create(
    model="qwen/qwen3-reranker-8b",
    query="capital of France",
    documents=["Berlin is in Germany.", "Paris is in France."],
    top_n=1,
)
print(ranked.results[0].index, ranked.results[0].relevance_score)
```

### Decisions

A decision model answers typed `questions` about a shared `state`.

```python
decision = keln.decisions.create(
    model="typesafe/jev-1.14",
    state="I was charged twice and want a refund.",
    questions={"refund": {"type": "noul", "instructions": "Is the customer asking for money back?"}},
)
print(decision.answers.refund)
```

### Transcriptions

```python
with open("meeting.wav", "rb") as audio:
    transcript = keln.audio.transcriptions.create(model="microsoft/mai-transcribe-2", file=audio)
print(transcript.text, transcript.usage.seconds)
```

To get subtitles, ask for the `srt` format:

```python
subtitles = keln.audio.transcriptions.create(
    model="microsoft/mai-transcribe-2", file=Path("meeting.wav"), response_format="srt"
)
```

`file` can be bytes, an open file, a path, or a tuple of a filename, the content and, optionally, a content type. The
SDK sends it as multipart, the way the OpenAI SDK does, and sends a list as repeated `name[]` fields.

An answer in the `text`, `srt` or `vtt` format is a string. An answer in any other format is a `KelnObject`.
`diarize=True` adds the speakers to a `verbose_json` answer.

### Speech

```python
speech = keln.audio.speech.create(model="google/gemini-3.8-flash-tts", input="Hello from Keln.", voice="Kore")
speech.write_to_file("hello.mp3")
print(speech.usage.seconds, speech.usage.cost)
```

The answer is a `SpeechAudio`:

- `content` holds the audio. It is MP3 unless `response_format` asks for `opus`, `flac`, `wav` or `pcm`.
- `write_to_file(path)` saves the audio to a file.
- `usage` comes from the answer's headers: `prompt_tokens`, `completion_tokens`, `cost` and `seconds`.

`voice` is one of the model's own voices, which `GET /v1/models` lists as `supported_voices`. For a conversation,
`input` can be a list of turns, each with its own `voice` and `instructions`.

### Image generation and editing

```python
picture = keln.images.generate(
    model="google/gemini-nano-banana-2.1",
    prompt="A lighthouse on a cliff at dawn, watercolor.",
    aspect_ratio="16:9",
)
Path("lighthouse.png").write_bytes(base64.b64decode(picture.data[0].b64_json))
print(picture.size, picture.usage.cost)
```

To edit, pass one image or a list of images together with a prompt:

```python
edited = keln.images.edit(
    model="google/gemini-nano-banana-2.1",
    image=[Path("room.png"), Path("lamp.png")],
    prompt="Put the lamp from the second picture on the desk in the first. Keep everything else as it is.",
)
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

With `stream=True`, the answer is a single event with the same fields: `image_generation.completed`, or
`image_edit.completed` for an edit.

If the model's filter blocks a request, the SDK raises `BadRequestError` with the code `moderation_blocked`. The
error's body says what was blocked: the prompt (`input`) or the picture (`output`). The SDK does not send a blocked
request again, so change the prompt first.

```python
from keln import BadRequestError

try:
    picture = keln.images.generate(model="google/gemini-nano-banana-2.1", prompt=prompt)
except BadRequestError as e:
    if e.code != "moderation_blocked":
        raise
    stage = json.loads(e.body)["error"]["moderation_details"]["moderation_stage"]
```

### Models

```python
for model in keln.models.list():
    print(model.id, model.context_length, model.pricing.prompt)
```

`keln.models.list()` calls `GET /v1/models` and returns every model a request can name. Loop over it, or read its
`data`. Each model has an `id`, `context_length`, `pricing`, `input_modalities` and `output_modalities`. Some models
also have `reasoning`, `supported_voices` or `supported_parameters`.

### Reading an answer

An answer is a `KelnObject`: a `dict` that you can also read by attribute. These two lines read the same value:

```python
completion.choices[0].message.content
completion["choices"][0]["message"]["content"]
```

- A field that the answer doesn't have reads as `None` by attribute.
- A name that is also a `dict` method, such as `items`, `keys`, `values`, `get`, `copy` or `update`, reads as that
  method by attribute. Read the names you choose yourself, such as a decision's questions, by key. Reading by key
  always works.
- `_request_id` is the API's id for the request. Quote it when you contact support.
- `to_dict()` returns plain dicts.

### Response headers

Each group of calls has `with_raw_response`, as the OpenAI SDK does. The same call then returns a `RawResponse`. Its
`headers` say how Keln served the request, and its `parse()` returns the answer.

```python
raw = keln.chat.completions.with_raw_response.create(
    model="moonshotai/kimi-k3.1-pro", messages=[{"role": "user", "content": "hi"}], service_tier="lite"
)
print(raw.headers.get("x-keln-mode"), raw.headers.get("x-ratelimit-remaining-requests"))
completion = raw.parse()
```

| Header | What it says |
| --- | --- |
| `x-keln-mode` | The mode the request ran in: `standard` or `lite` |
| `x-keln-lite-fallback` | Why a lite request ran in standard mode |
| `x-keln-inert-params` | The fields Keln accepted and did not act on |
| `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests` | The key's allowance |

### Streaming

`stream=True` returns a `Stream`, or an `AsyncStream` on `AsyncKeln`. A chat stream gives you chunks. A responses or
image stream gives you events. To stop early, call `close()` or use the stream in a `with` block.

A chat stream that Keln could not finish ends with a `stream_interrupted` chunk. The SDK then raises `KelnApiError`
with that `code`, after it has given you the text that arrived. Retrying is safe, and only the tokens that were
delivered are billed.

A Responses stream passes its `error` and `response.failed` events through for you to read.

## Sandboxes

| Call | What it does |
|---|---|
| `keln.sandboxes.create(...)` | Starts a sandbox and waits until it is running. The call has no deadline of its own. It takes `template` or `image`, `cpu`, `memory_mb`, `timeout_s`, `env`, `metadata` and `network`. Pass `wait=False` to return at once. Pass `idempotency_key` to use your own key instead of the generated one. |
| `keln.sandboxes.get(id)` | Reads a sandbox. This works for a stopped sandbox too. |
| `keln.sandboxes.list(...)` | Iterates over every page of sandboxes, newest first. It takes `metadata`, `state` and `limit`, which is the page size. |
| `keln.templates.list()` | Lists the templates with their default sizes. |
| `sandbox.refresh()` | Reads the sandbox again and updates the object. |
| `sandbox.update(network=, ports=)` | Replaces the network policy, the open ports, or both. |
| `sandbox.set_timeout(seconds)` | Sets the expiry to `seconds` from now. |
| `sandbox.pause()` | Pauses the sandbox and keeps its memory, processes and files. Billing stops. |
| `sandbox.resume(timeout_s=)` | Resumes a paused sandbox and waits until it is running. |
| `sandbox.snapshot(...)` | Saves the sandbox's files as an image. See *Images*. |
| `sandbox.delete()` | Stops the sandbox and deletes its contents. Deleting a stopped sandbox changes nothing. |

### A sandbox's fields

A sandbox has the API's fields as attributes: `id`, `state`, `image`, `memory_mb`, `expires_at`, `end_reason`, `ports`,
`port_token` and the rest. `raw` holds the object exactly as the API sent it, so a field that the API adds later is
available through `raw`. A state that the API adds later arrives as a plain string. `Command`, `Terminal` and
`SandboxImage` objects work the same way.

### When `create` or `resume` does not finish

- `create` raises `KelnError` with the code `sandbox_not_running` when the sandbox stops instead of reaching
  `running`. `resume` raises the same error when the sandbox ends up paused or stopped.
- If `create` raises, or you cancel it, it stops the sandbox first, because you have no other way to reach that
  sandbox.
- If the wait runs out, `create` stops the sandbox before it raises. This can take a few seconds more.
- `create` begins with one request that makes the sandbox. Until that request returns, you have no id for the
  sandbox, so a `timeout` or a cancel at that moment can leave it running until its `timeout_s`. If that matters, pass
  your own `idempotency_key`: calling `create` again with the same key returns the same sandbox.

## Images

An image is a saved copy of a running sandbox's files: its whole disk, but not its memory or its processes. New
sandboxes can start from an image. Images bill by size per GB-month while they are stored. Sandbox images are at
`keln.sandbox_images`, because `keln.images` is image generation.

```python
sandbox.commands.run("make setup", cwd="/home/user/app")
image = sandbox.snapshot(metadata={"app": "reports"})
copy = keln.sandboxes.create(image=image.id)
```

| Call | What it does |
|---|---|
| `sandbox.snapshot(...)` | Saves the sandbox's files as an image and waits until the image is `ready` or `failed`. The only deadline is `timeout`. It takes `metadata`. Pass `wait=False` to return at once. Pass `idempotency_key` to use your own key instead of the generated one. |
| `keln.sandbox_images.create(sandbox_id, ...)` | Does the same, given the sandbox's id. |
| `keln.sandbox_images.get(id)` | Reads an image. |
| `keln.sandbox_images.list(...)` | Iterates over every page of images, newest first. It takes `state` and `limit`, which is the page size. Without `state`, it lists the images that are `creating`, `ready` or `failed`. |
| `keln.sandbox_images.delete(id)`, `image.delete()` | Deletes an image. Its storage billing ends. Sandboxes that started from it keep running. |
| `image.refresh()` | Reads the image again and updates the object. |
| `image.wait(timeout=)` | Waits until the image leaves `creating`. |
| `keln.sandboxes.create(image=)` | Starts a sandbox from an image that is `ready`. The sandbox gets the image's size unless you pass `cpu` or `memory_mb`. |

### An image's fields

An image has the API's fields as attributes: `id`, `state`, `sandbox_id`, `template`, `cpu`, `memory_mb`,
`size_bytes`, `ready_at`, `error`, `metadata` and the rest, plus `raw`.

A failed image is a result, not an exception. Its `state` is `failed`, and its `error` says why, as
`{"code", "message"}` with a `code` such as `snapshot_failed`.

### When `snapshot` does not finish

- If the wait in `snapshot` fails, or you cancel it, `snapshot` deletes the image, because the call never returned
  it to you. Nothing is left that bills.
- If the wait runs out, `snapshot` deletes the image before it raises. This can take a few seconds more.
- As with `create`, a `timeout` or a cancel during the first request can leave the image saved. Calling `snapshot`
  again with your own `idempotency_key` returns it.

### Rules for saving an image

- The sandbox keeps running while it is saved, and it bills as usual.
- Files are saved. Environment variables set through the API are not.
- A sandbox saves one image at a time. A second save at the same time is a `409 snapshot_in_progress`.
- A sandbox can't be paused while it is being saved, and a paused sandbox can't be saved: that is a
  `409 sandbox_not_running`.
- A workspace holds at most 20 images that are `creating` or `ready`. One more is a `429 image_limit`: delete an
  image to make room. The SDK retries this 429 like any other 429, so the call raises once the retries run out.
- Starting a sandbox from an image that isn't `ready` is a `409 image_not_ready`.
- After a delete, the image is a `404 image_not_found`. If a delete is sent again because its first answer was lost,
  the second one raises that 404 even though the image is gone.

## Commands

A command given as a string runs through `bash -lc`. A command given as a list runs the program directly.

```python
result = sandbox.commands.run(
    "make test",
    cwd="/home/user/app",
    env={"CI": "1"},
    timeout_s=300,
    on_stdout=lambda text: print(text, end=""),
)
print(result.exit_code, result.stderr)

sandbox.commands.run(["ls", "-l", "/tmp"])
```

### Run a command and wait for it

`run` waits for the command to exit and returns a `CommandResult` with `id`, `exit_code`, `stdout`, `stderr`,
`exit_signal` and `oom_killed`. A non-zero exit code is a result, not an exception. `stdout` and `stderr` are text.
`on_stdout` and `on_stderr` receive the same text as it arrives. With `AsyncKeln`, a callback can be a coroutine
function.

### Read a command's events as they arrive

```python
for event in sandbox.commands.stream("make test"):
    if event.type == "stdout":
        print(event.data)  # bytes
    if event.type == "exit":
        print(event.exit_code)
```

The events are `started`, `stdout`, `stderr` and `exit`. Each event has an `id`, which is its position in the stream.
An event type that the API adds later also comes through, with its name in `type` and its data in `raw`. If you stop
iterating, the command keeps running.

### Run a command in the background

`start` runs a command in the background and returns at once:

```python
command = sandbox.commands.start("cat", stdin=True)
command.write("hello\n")
command.close_stdin()
print(command.wait().stdout)
```

### All command calls

| Call | What it does |
|---|---|
| `sandbox.commands.run(cmd, ...)` | Runs a command until it exits. It takes `cwd`, `env`, `user`, `timeout_s`, `stdin`, `idempotency_key`, `on_stdout` and `on_stderr`. |
| `sandbox.commands.stream(cmd, ...)` | Runs a command and iterates over its events. |
| `sandbox.commands.start(cmd, ...)` | Starts a command in the background and returns a `Command`. |
| `sandbox.commands.get(id)`, `.list()` | Finds commands, both running and exited. |
| `command.wait(...)` | Waits for the command to exit and returns the result. It takes `on_stdout` and `on_stderr`. |
| `command.events(last_event_id=)` | Iterates over the events from the start, or from after `last_event_id`. |
| `command.refresh()` | Reads the command again and updates the object. |
| `command.kill()`, `command.signal(signal)` | Sends SIGKILL, or sends a signal given by name or number. |
| `command.write(data)`, `command.close_stdin()` | Writes to the command's stdin, or closes it. |

`timeout_s` is enforced by the API: the API kills the command after it has run for that many seconds.

The API calls the signal that ended a command `signal`. The SDK calls it `command.exit_signal`, because
`command.signal()` is the method that sends a signal. `CommandResult` uses the same name.

## Files

All paths are absolute.

```python
sandbox.files.write("/home/user/data.bin", b"\x00\x01")
sandbox.files.write("/home/user/note.txt", "hello")
with open("big.tar", "rb") as f:
    sandbox.files.write("/home/user/big.tar", f)

data = sandbox.files.read("/home/user/data.bin")
text = sandbox.files.read_text("/home/user/note.txt")
for chunk in sandbox.files.stream("/home/user/big.tar"):
    ...
```

| Call | What it does |
|---|---|
| `sandbox.files.read(path)`, `.read_text(path)` | Returns the file's bytes, or its text decoded as UTF-8. |
| `sandbox.files.stream(path)` | Iterates over the chunks of a large file. |
| `sandbox.files.write(path, data)` | Writes a file of any size. `data` can be bytes, text, a binary file or an iterable of bytes. With `AsyncKeln`, it can also be an async iterable. |
| `sandbox.files.list(path)`, `.stat(path)` | Returns a directory's entries, or the entry at a path, as `FileInfo`. |
| `sandbox.files.delete(path)` | Deletes a file or a link. Deleting a directory is a `409 is_a_directory`: delete a directory with a command instead. |
| `sandbox.files.mkdir(path)` | Creates a directory and its parents. |
| `sandbox.files.move(src, dst, overwrite=)` | Moves or renames a file. `dst` is the full new path. |

## Terminals

```python
terminal = sandbox.terminals.create("python3", cols=100, rows=30)
with terminal.attach() as socket:
    socket.send("print(6 * 7)\nexit()\n")
    for output in socket:
        print(output)
    print(socket.exit_code)
```

| Call | What it does |
|---|---|
| `sandbox.terminals.create(cmd, ...)` | Starts a program on a pseudo-terminal. It takes `cwd`, `env`, `cols` and `rows`. Without `cmd`, it runs a login shell. |
| `sandbox.terminals.list()`, `.get(id)` | Finds terminals. |
| `terminal.attach()` | Opens a `TerminalSocket`. |
| `terminal.resize(cols, rows)`, `.refresh()`, `.kill()` | Resizes the terminal, reads it again, or ends its program. |
| `socket.send(data)`, `socket.resize(cols, rows)` | Sends input, or resizes the terminal. |
| `for output in socket` | Iterates over the output bytes until the program exits. |
| `socket.recv(timeout=)` | Returns the next output, or `None` once the output has ended. If `timeout` runs out, it raises `KelnTimeoutError` and leaves the socket open. |
| `socket.exit_code` | The program's exit code, once the socket has ended. |
| `socket.close()` | Closes the socket. The program keeps running. |

If the socket's connection is lost while the program runs, the iteration raises `KelnConnectionError`. Call
`terminal.attach()` again to continue. A socket receives the output written while it is attached.

## Web

`keln.web` searches the web and reads pages directly, without a model. These calls go to `https://api.keln.ai` and
bill per call.

```python
found = keln.web.search("gpu spot prices", max_results=5, allowed_domains=["aws.amazon.com"])
for page in found.results:
    print(page.url, page.published, page.title)

pages = keln.web.fetch(["https://example.com/a", "https://example.com/b"], query="pricing table")
print(pages.results[0].content, pages.failed, pages.usage.cost)
```

- `max_age_hours` on a search keeps only pages the search engine read within that many hours. Use it for data that
  changes. It returns fewer results.
- `query` on a fetch returns the passages that are relevant to the query, instead of the start of each page.
- `max_chars` on a fetch cuts each page to that length.
- A URL that could not be read is listed in `failed`. That is not an error, and a call where every URL failed bills
  nothing.

## Errors

Every error is a subclass of `KelnError`. To decide what to do with an error, check its `code`. Messages are meant
for people to read.

```python
from keln import KelnApiError

try:
    sandbox.files.read("/no/such/file")
except KelnApiError as e:
    if e.code != "file_not_found":
        raise
```

### `KelnApiError`

The API answered with an error: a non-2xx status, or an error event on a stream. The exception has `status`, `code`,
`type`, `param`, `message`, `retry_after`, `request_id`, `headers` and `body`, which is the whole body as received. An
error on a stream has no `status`.

A non-2xx answer raises the subclass named for its status, as the OpenAI SDK does:

| Status | Exception |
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

The SDK could not reach the API, or a stream was interrupted and the SDK could not reattach to it.

### `KelnTimeoutError`

Your `timeout` ran out.

### Errors while a command runs

When an error happens while a command runs, `command_id` on the exception names the command. The command may still be
running, and `sandbox.commands.get(command_id).wait()` picks it up again. If the request that starts a command gets
no answer, `command_id` is `None`, and it is not known whether the command ran.

The API key never appears in an exception, a log or a `repr`.

## Retries and streams

### Inference and web calls

Calls on api.keln.ai retry exactly as the OpenAI SDK does:

- The SDK sends a call again after a transport failure, a `408`, a `409`, a `429` or any `5xx`, up to `max_retries`
  times. The default is 2.
- It waits as long as `retry-after-ms` or `Retry-After` asks, up to two minutes. Without either header, it waits 0.5
  seconds, doubling up to 8 seconds, minus a random part of up to a quarter.
- A `Retry-After` longer than two minutes raises at once.
- `x-should-retry: true` or `false` from the server overrides everything else.
- Each try carries its number in `X-Keln-Retry-Count`.
- A stream is retried until its answer starts, and never after that.

### Sandbox calls

On the Sandbox API, the SDK retries transport failures, `429`, `502` and `503` with backoff, up to `max_retries` times
(default 5), and it waits as long as `Retry-After` says. It retries only calls that are safe to repeat: reads, deletes,
and every POST that carries an `Idempotency-Key`. Every other failure raises at once.

A `409 idempotency_key_in_use` means the first request with that key is still running. One example is a `create` that
is still waiting for its sandbox. The call waits for that first request to end, for as long as `Retry-After` says or
with the same backoff. This wait does not count against `max_retries`. Your `timeout` and cancellation still end it.

If a delete is sent again because its first answer was lost, the second one raises `404 file_not_found` even though
the file is gone.

### Idempotency keys

`create`, `snapshot`, `run`, `stream` and `start` each send a generated `Idempotency-Key`, so a retry never starts a
second sandbox, saves a second image or runs a command twice. If you pass your own `idempotency_key`, the SDK uses it
instead.

### Event streams

If an event stream is interrupted, or stays silent longer than `stream_idle_timeout`, the SDK reattaches from the last
event with `Last-Event-ID`, so no event is lost or repeated. Only a reattach that receives nothing at all, not even a
ping, counts against `max_reattach_attempts`, so a long, quiet command survives any number of interruptions.

An `error` event ends the stream and raises. The command itself may still be running.

## Timeouts and cancellation

Every call takes `timeout`: the number of seconds the whole call may take, including retries and waits. When it runs
out, the call raises `KelnTimeoutError`. If the wait inside `create` or `snapshot` runs out, the call stops the sandbox
or deletes the image before it raises, which can take a few seconds more.

```python
sandbox.commands.run("sleep 1000", timeout=5)
```

`timeout` and cancellation are the only deadlines. The SDK sets no limit of its own on output, file size or wait time.

A `timeout` stops the waiting, not the command. To stop a command, use `sandbox.commands.start()` and
`command.kill()`, or pass `timeout_s` to have the API stop it.

The SDK checks `timeout` between reads, so a call can run past it by the time one read takes. On a stream, the API's
regular pings keep that short.

With `AsyncKeln`, cancel the task, or use `asyncio.timeout`, which ends a call at once. A cancelled `create` or
`snapshot` first stops the sandbox or deletes the image:

```python
async with asyncio.timeout(5):
    await sandbox.commands.run("sleep 1000")
```

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
