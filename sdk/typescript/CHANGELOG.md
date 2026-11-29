# Changelog

## 0.1.0 (2026-11-29)

The first release.

- **Inference** on api.keln.ai: chat completions and responses, streamed or not, embeddings, rerank, decisions,
  transcriptions, speech, image generation and editing, and the model list.
- **Sandboxes** on sandbox.keln.ai: start, list, pause, resume, set a timeout, save as an image and stop. Run commands
  with streamed output, stdin and signals. Read, write, list, move and delete files. Open terminals.
- **Web:** search the web and read pages.
- Retries with backoff on calls that are safe to repeat, streams that pick up where they left off, and one error class
  per status. Every call takes an `AbortSignal`.
- `withResponse()` on every api.keln.ai call gives the response headers and the request ID.
