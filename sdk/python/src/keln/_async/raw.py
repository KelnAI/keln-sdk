"""`with_raw_response`: the calls on api.keln.ai, each answering with the HTTP response its answer came in."""

from __future__ import annotations

from typing import Any

import httpx2

from .._models import RawResponse
from .._shared import captured_responses


class AsyncRawResponses:
    """`resource.with_raw_response`: the calls of `resource`, each answering a `RawResponse` whose `parse()` is the
    answer the call gives without it."""

    def __init__(self, resource: object) -> None:
        self._resource = resource

    def __getattr__(self, name: str) -> Any:
        method = None if name.startswith("_") else getattr(self._resource, name, None)
        if not callable(method):
            raise AttributeError(name)

        async def call(*args: Any, **kwargs: Any) -> RawResponse[Any]:
            seen: list[httpx2.Response] = []
            token = captured_responses.set(seen)
            try:
                parsed = await method(*args, **kwargs)
            finally:
                captured_responses.reset(token)
            return RawResponse(parsed, seen[-1])

        return call


class AsyncApiResource:
    """A group of calls on api.keln.ai."""

    @property
    def with_raw_response(self) -> AsyncRawResponses:
        """The same calls, each answering a `RawResponse`: the answer's HTTP headers beside it."""
        return AsyncRawResponses(self)
