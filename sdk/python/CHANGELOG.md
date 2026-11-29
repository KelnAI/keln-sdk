# Changelog

## 0.1.0 (2026-11-29)

The first release.

- **Inference** on api.keln.ai: chat completions and responses, streamed or not, embeddings, rerank, decisions,
  transcriptions, speech, image generation and editing, and the model list.
- **Sandboxes** on sandbox.keln.ai: start, list, pause, resume, set a timeout, save as an image and stop. Run commands
  with streamed output, stdin and signals. Read, write, list, move and delete files. Open terminals.
- **Web:** search the web and read pages.
- Two clients with the same methods: `Keln` for synchronous code and `AsyncKeln` for async code.
- Retries with backoff on calls that are safe to repeat, streams that pick up where they left off, and one error class
  per status.
- `with_raw_response` on every api.keln.ai call gives the response headers and the request ID.
