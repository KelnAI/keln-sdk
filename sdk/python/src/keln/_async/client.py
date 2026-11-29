"""The client."""

from __future__ import annotations

import os

import httpx2

from .._errors import KelnError
from .._shared import (
    DEFAULT_API_MAX_RETRIES,
    DEFAULT_API_URL,
    DEFAULT_BASE_URL,
    DEFAULT_MAX_REATTACH_ATTEMPTS,
    DEFAULT_MAX_RETRIES,
    DEFAULT_STREAM_IDLE_TIMEOUT_S,
)
from .http import AsyncHttp
from .images import AsyncSandboxImages
from .inference import (
    AsyncAudio,
    AsyncChat,
    AsyncDecisions,
    AsyncEmbeddings,
    AsyncImages,
    AsyncModels,
    AsyncRerank,
    AsyncResponses,
)
from .sandboxes import AsyncSandboxes, AsyncTemplates
from .web import AsyncWeb


class AsyncKeln:
    """The Keln API.

    `api_key` defaults to `KELN_API_KEY`, `base_url` to `KELN_SANDBOX_URL`, then https://sandbox.keln.ai, and `api_url`,
    the address of inference (`keln.chat`, `keln.responses`, `keln.embeddings`, `keln.rerank`, `keln.decisions`,
    `keln.audio`, `keln.images`), `keln.models` and `keln.web`, to `KELN_API_URL`, then https://api.keln.ai.

    `timeout` is the default for every call's own `timeout`: the seconds a call may take in all, retries and waits
    included. The default is no deadline. When the wait in `sandboxes.create` or `sandbox_images.create` runs out, the
    call stops the sandbox or deletes the image before it raises, which can take a few seconds more. `max_retries` is
    how many times a failed call is sent again: by default 2 on api.keln.ai and 5 for a sandbox call that is safe to
    repeat. `max_reattach_attempts` is how many reattaches in a row may deliver nothing, not even a ping, before a
    command's stream fails. `stream_idle_timeout` is how long a command's stream may stay silent between its bytes
    before it reattaches; the wait for a stream to open does not count. `transport` is an `httpx2` transport for tests
    or proxies, and carries HTTP only: terminal sockets connect to `base_url` directly.

    `keln.sandbox_images` holds the images saved from sandboxes; `keln.images` is image generation.
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        api_url: str | None = None,
        transport: httpx2.AsyncBaseTransport | None = None,
        timeout: float | None = None,
        max_retries: int | None = None,
        stream_idle_timeout: float | None = DEFAULT_STREAM_IDLE_TIMEOUT_S,
        max_reattach_attempts: int = DEFAULT_MAX_REATTACH_ATTEMPTS,
    ) -> None:
        key = (api_key or os.environ.get("KELN_API_KEY") or "").strip()
        if not key:
            raise KelnError("No API key: pass api_key= or set KELN_API_KEY")
        # A header can't carry these, and the HTTP library's refusal quotes the header it refused.
        if not key.isascii() or not key.isprintable():
            raise KelnError("The API key holds characters a request header can't carry")
        self._base_url = (base_url or os.environ.get("KELN_SANDBOX_URL") or DEFAULT_BASE_URL).rstrip("/")
        if max_retries is not None and (not isinstance(max_retries, int) or max_retries < 0):
            raise KelnError("max_retries must be a non-negative integer")
        self._http = AsyncHttp(
            api_key=key,
            base_url=self._base_url,
            transport=transport,
            timeout=timeout,
            max_retries=DEFAULT_MAX_RETRIES if max_retries is None else max_retries,
            stream_idle_timeout=stream_idle_timeout,
            max_reattach_attempts=max_reattach_attempts,
        )
        self._api_http = AsyncHttp(
            api_key=key,
            base_url=(api_url or os.environ.get("KELN_API_URL") or DEFAULT_API_URL).rstrip("/"),
            transport=transport,
            timeout=timeout,
            max_retries=DEFAULT_API_MAX_RETRIES if max_retries is None else max_retries,
            stream_idle_timeout=stream_idle_timeout,
            max_reattach_attempts=max_reattach_attempts,
        )
        self.sandboxes = AsyncSandboxes(self._http)
        self.templates = AsyncTemplates(self._http)
        self.sandbox_images = AsyncSandboxImages(self._http)
        self.web = AsyncWeb(self._api_http)
        self.chat = AsyncChat(self._api_http)
        self.responses = AsyncResponses(self._api_http)
        self.embeddings = AsyncEmbeddings(self._api_http)
        self.rerank = AsyncRerank(self._api_http)
        self.decisions = AsyncDecisions(self._api_http)
        self.audio = AsyncAudio(self._api_http)
        self.images = AsyncImages(self._api_http)
        self.models = AsyncModels(self._api_http)

    def __repr__(self) -> str:
        return f"AsyncKeln(base_url={self._base_url!r})"

    async def __aenter__(self) -> AsyncKeln:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.close()

    async def close(self) -> None:
        """Close the client's connections."""
        await self._http.close()
        await self._api_http.close()
