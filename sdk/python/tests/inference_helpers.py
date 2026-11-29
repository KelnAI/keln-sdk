"""Stand-ins for api.keln.ai in the inference tests: scripted answers, event-stream bodies, and a body that drops."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any

import httpx2

KEY = "kn-test-key"
API = "https://api.keln.ai"


class Chunks(httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """A body that arrives in `chunks`, for both clients, and then ends, or drops when `drop` is set."""

    def __init__(self, chunks: list[bytes], *, drop: bool = False) -> None:
        self.chunks = chunks
        self.drop = drop

    def __iter__(self) -> Iterator[bytes]:
        yield from self.chunks
        if self.drop:
            raise httpx2.ReadError("connection reset by peer")

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            yield chunk
        if self.drop:
            raise httpx2.ReadError("connection reset by peer")


def sse(*events: Any, done: bool = True, comments: bool = True) -> list[bytes]:
    """An event stream: each event a dict (sent as `data:`) or an (event name, dict) pair, `: keepalive` comments
    between them as the API sends, and `data: [DONE]` at the end."""
    out = []
    for e in events:
        if comments:
            out.append(b": keepalive\n\n")
        if isinstance(e, tuple):
            name, data = e
            out.append(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode())
        else:
            out.append(f"data: {json.dumps(e)}\n\n".encode())
    if done:
        out.append(b"data: [DONE]\n\n")
    return out


Answer = httpx2.Response | Exception | Callable[[httpx2.Request], httpx2.Response]


def stand_in(seen: list[httpx2.Request], answers: list[Answer]) -> httpx2.MockTransport:
    """Answers each request with the next of `answers`: a response, an exception to raise, or a function of the
    request. Every request is kept in `seen`, its body read."""

    def handler(request: httpx2.Request) -> httpx2.Response:
        request.read()
        seen.append(request)
        answer = answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        if callable(answer):
            return answer(request)
        return answer

    return httpx2.MockTransport(handler)


def error(
    status: int, code: str | None = None, message: str = "Something went wrong.", headers: dict[str, str] | None = None
) -> httpx2.Response:
    """The API's error envelope, with its request id."""
    body: dict[str, Any] = {"error": {"message": message, "type": "keln_error"}}
    if code is not None:
        body["error"]["code"] = code
    return httpx2.Response(status, json=body, headers={"x-keln-request-id": f"req-{status}", **(headers or {})})


def body_of(request: httpx2.Request) -> Any:
    return json.loads(request.content)


def form_of(request: httpx2.Request) -> list[tuple[str, str | None, str | None, bytes]]:
    """A multipart request's parts in order: (name, filename, content type, body)."""
    import email.parser
    import email.policy

    head = b"Content-Type: " + request.headers["content-type"].encode() + b"\r\n\r\n"
    message = email.parser.BytesParser(policy=email.policy.HTTP).parsebytes(head + request.content)
    return [
        (part.get_param("name", header="content-disposition"), part.get_filename(),
         part.get("content-type"), part.get_payload(decode=True))
        for part in message.iter_parts()
    ]
