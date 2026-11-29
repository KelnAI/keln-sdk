# Portions adapted from openai-python (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
"""A streamed inference answer: its chunks or events, one at a time.

The stream ends at `data: [DONE]`, raises on a chunk that carries `error` (Keln's `stream_interrupted` is one), and
yields every other event's data. It checks the caller's deadline between chunks and raises a transport failure as
`KelnConnectionError`.

A stream is not sent again once its answer has started. The request that opens it is.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

import httpx2

from .._errors import KelnApiError, KelnConnectionError, error_from_chunk, scrub
from .._models import KelnObject
from .._shared import Deadline, request_id
from .._sse import SseDecoder


class AsyncStream:
    """`async for chunk in stream`. A chunk is a `KelnObject`. The stream closes itself at its end, at an error, and on
    `close()` or leaving `async with`. `request_id` is the API's id for the request."""

    def __init__(self, response: httpx2.Response, *, operation: str, deadline: Deadline, secret: str) -> None:
        self.response = response
        self.request_id = request_id(response.headers)
        self._operation = operation
        self._deadline = deadline
        self._secret = secret
        self._iterator = self.__stream__()

    def __aiter__(self) -> AsyncIterator[KelnObject]:
        return self._iterator

    async def __anext__(self) -> KelnObject:
        return await self._iterator.__anext__()

    async def __aenter__(self) -> AsyncStream:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.close()

    async def close(self) -> None:
        """Close the answer and release its connection. Reading to the end does this too."""
        await self.response.aclose()

    def _malformed(self, raw: str) -> KelnApiError:
        return KelnApiError(
            operation=self._operation,
            status=None,
            code=None,
            type=None,
            message="a stream event whose data is not JSON",
            body=scrub(raw, self._secret),
            request_id=self.request_id,
        )

    async def __stream__(self) -> AsyncIterator[KelnObject]:
        decoder = SseDecoder()
        try:
            async for chunk in self.response.aiter_bytes():
                self._deadline.check(self._operation)
                for sse in decoder.feed(chunk):
                    if sse.data.startswith("[DONE]"):
                        return
                    try:
                        data: Any = json.loads(sse.data)
                    except ValueError:
                        raise self._malformed(sse.data) from None
                    if isinstance(data, dict) and data.get("error"):
                        raise error_from_chunk(
                            self._operation, data, sse.data, secret=self._secret, request_id=self.request_id
                        )
                    yield KelnObject.construct(data, self.request_id)
        except (httpx2.TransportError, httpx2.DecodingError) as e:
            self._deadline.check(self._operation)
            failure = KelnConnectionError(
                scrub(f"Keln {self._operation} failed: the connection closed before the stream finished: {type(e).__name__}: {e}",
                      self._secret)
            )
            raise failure from e
        finally:
            await self.response.aclose()
