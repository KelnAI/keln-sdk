# @keln.ai/mcp

The Keln MCP server gives MCP clients, such as Claude Code, Cursor and Claude Desktop, two sets of tools:

- **Sandboxes:** start a sandbox, run commands in it, read and write its files, open a port, save it as an image, and
  stop it.
- **Web:** search the web and read a page.

The server runs on your machine. Your MCP client starts it and talks to it over stdio. The server calls the Keln
Sandbox API and the Keln API through `@keln.ai/sdk`. It supports the 2026-07-28 version of the MCP protocol, and also
clients that still use the 2025-11-25 version.

## Connect a client

Every client needs the following:

- `KELN_API_KEY`: your Keln API key. This one is required.
- `KELN_SANDBOX_URL`: optional. The default is `https://sandbox.keln.ai`.
- `KELN_API_URL`: optional. It is the address of the web tools, and the default is `https://api.keln.ai`.
- Node 22 or newer, because each client starts the server with `npx`.

### Claude Code

```bash
claude mcp add keln -e KELN_API_KEY="$KELN_API_KEY" -- npx -y @keln.ai/mcp
```

Add `--scope user` to use the server in every project.

### Cursor

Put this in `~/.cursor/mcp.json`, or in `.cursor/mcp.json` to use the server in one project. Cursor reads the key from
your environment:

```json
{
  "mcpServers": {
    "keln": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@keln.ai/mcp"],
      "env": { "KELN_API_KEY": "${env:KELN_API_KEY}" }
    }
  }
}
```

### Claude Desktop

Put this in `claude_desktop_config.json`, then quit Claude Desktop and start it again. On macOS, the file is
`~/Library/Application Support/Claude/claude_desktop_config.json`. On Windows, it is
`%APPDATA%\Claude\claude_desktop_config.json`.

```json
{
  "mcpServers": {
    "keln": {
      "command": "npx",
      "args": ["-y", "@keln.ai/mcp"],
      "env": { "KELN_API_KEY": "your key" }
    }
  }
}
```

The key is stored in that file as plain text, so keep the file private. If Claude Desktop can't find `npx`, put the
full path to `npx` in `command`. `which npx` prints it on macOS, and `where npx` on Windows.

## Tools

Every tool that acts on a sandbox takes `sandbox_id`, so a model can work with several sandboxes at once.

| Tool | What it does | Hints |
|---|---|---|
| `create_sandbox` | Starts a sandbox and waits until it is running. It takes `template` or `image`, `cpu`, `memory_mb`, `timeout_s`, `metadata`, `network` and `env`. | not destructive |
| `list_sandboxes` | Lists sandboxes. It takes `state` and `metadata`. | read-only |
| `get_sandbox` | Reads one sandbox. | read-only |
| `delete_sandbox` | Stops a sandbox and deletes its files. | destructive |
| `set_sandbox_timeout` | Sets the sandbox to stop `timeout_s` seconds from now. | idempotent, destructive |
| `pause_sandbox` | Pauses the sandbox and keeps its memory, processes and files. Billing stops. | idempotent, not destructive |
| `resume_sandbox` | Resumes a paused sandbox and waits until it is running. It takes `timeout_s`. | idempotent, not destructive |
| `snapshot_sandbox` | Saves a sandbox's files as an image and waits until the image is ready. It takes `metadata`. `create_sandbox` with `image` starts new sandboxes from the image. | not destructive |
| `list_images` | Lists images. It takes `state`. | read-only |
| `delete_image` | Deletes an image. Its storage billing ends. | destructive |
| `run_command` | Runs a shell line and returns `exit_code`, `stdout` and `stderr`. With `background: true`, it returns the `command_id` at once. It takes `cwd`, `env`, `user`, `timeout_s`, `stdin` and `max_output_chars`. | destructive, open world |
| `command_output` | Reads a command's output from the start, and waits up to `wait_s` seconds for the command to exit. It returns `state`, `exit_code`, `stdout` and `stderr`, plus a `note` when the read stopped while output was still arriving. | read-only |
| `send_stdin` | Writes `data` to a command's stdin. With `close: true`, it then closes stdin. | destructive |
| `kill_command` | Sends SIGKILL to a command. | destructive |
| `read_file` | Reads a file as UTF-8 text, or as base64 with `encoding: "base64"`. | read-only |
| `write_file` | Writes a file from text, or from base64 with `encoding: "base64"`. | destructive |
| `list_files` | Lists a directory. | read-only |
| `open_port` | Opens one more port, in addition to the ports already open. It returns the port's `url`, and its `port_token` when the port is private. | not destructive |
| `web_search` | Searches the web. It takes `query`, `max_results`, `allowed_domains`, `blocked_domains` and `max_age_hours`. Each call bills one search. | read-only, open world |
| `web_fetch` | Reads up to 5 pages as clean text. It takes `urls`, `query` and `max_chars`. Each call bills one fetch, or nothing when every URL failed. | read-only, open world |

`run_command`, `send_stdin`, `write_file` and `set_sandbox_timeout` are marked destructive because each can lose
something. The first three can overwrite or remove a file, and a short timeout stops the sandbox.

## What to expect

### Errors

- When the API refuses a call, the tool returns a tool error (`isError: true`). Its text is `<code>: <message>`, so
  a model can act on it. For example, `sandbox_paused` tells the model to resume the sandbox.
- An error that has no code, such as when the server can't reach the API, starts with `keln_error:`.
- Any other error returns `Something went wrong. Please try again.`, and the details go to the log.

A non-zero exit code is a normal result, not a tool error.

### Long output

`run_command` and `command_output` keep `max_output_chars` characters of each stream: half from the start and half
from the end. The default is 30,000. A note in the text marks the cut, for example
`[... 970000 characters cut ...]`. The note does not count toward the number. The caller sets `max_output_chars`, up
to 100,000. A larger value is an input error.

### Reading a running command

`command_output` reads from the command's first event each time, and it closes its stream before it returns.

- On a running command, it reads for `wait_s` seconds or for one second, whichever is longer. So `wait_s: 0` takes
  about a second.
- If the read runs out of time while output is still arriving, the result says so in `note`. A cut note then counts
  only the output read so far: `[... 419394 characters cut from the output read so far ...]`. A larger `wait_s` reads
  further.
- For a command that has exited, it returns as soon as the events end.

### Long commands

An MCP client gives up on a call after its own timeout, and a command stops when its sandbox stops. Run anything that
takes more than about a minute in the background, and extend the sandbox with `set_sandbox_timeout`.

### Text and binary files

`read_file` refuses a file that isn't valid UTF-8, with `not_utf8`, instead of changing its bytes. `write_file` refuses
`content` that isn't valid base64 when `encoding` is `base64`.

### Images

- `snapshot_sandbox` saves the sandbox's files, which is its whole disk. It does not save the sandbox's memory, its
  processes or the environment variables it was created with.
- The sandbox keeps running while it is saved. A paused sandbox can't be saved.
- If a save does not succeed, the tool returns the image with `state: "failed"` and its `error`. That is a normal
  result.
- An image bills by size while it is stored. A workspace holds at most 20 images that are `creating` or `ready`: use
  `delete_image` to make room.

### Open ports

`open_port` reads the sandbox's list of open ports and writes it back with the new port added, one call at a time. A
port that is already open is returned as it is, even if the call asked for a different `public` value.

### When the client exits

The server exits when stdin closes. It aborts the calls that are still running. Commands that those calls started
keep running in the sandbox until they exit or the sandbox stops.

### The API key

The key never appears in a tool result, an error or a log. Only MCP messages go to stdout, and logs go to stderr.

### User-Agent

The server sends `keln-sdk-typescript/<version> keln-mcp/<version>`.

## Licence

Apache-2.0.
