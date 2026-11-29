"""Every call to the API: retries, the caller's deadline, errors, the command event stream and the terminal socket."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncGenerator, Awaitable, Callable
from functools import partial
from typing import Any, TypeVar
from urllib.parse import quote

import httpx2
from websockets.asyncio.client import ClientConnection
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import InvalidStatus, InvalidURI, WebSocketException

from .._errors import KelnApiError, KelnConnectionError, KelnError, error_from_body, error_from_event, scrub
from .._models import CommandEvent, KelnObject, decode_event
from .._shared import (
    USER_AGENT,
    Deadline,
    api_backoff,
    api_should_retry,
    backoff,
    capture,
    platform_headers,
    request_id,
    retryable,
    sandbox_path,
    ws_base,
)
from .._sse import SseDecoder
from .streaming import AsyncStream

T = TypeVar("T")
Timeout = float | Deadline | None

logger = logging.getLogger("keln")
# `websockets` logs every request header at DEBUG, the API key among them. This logger belongs to no hierarchy, so no
# logging setup can turn that on.
_ws_logger = logging.Logger("keln.websocket", logging.INFO)
_sleep = asyncio.sleep

_TRANSPORT_FAILURES = (httpx2.TransportError, httpx2.DecodingError, WebSocketException)
_PERMANENT_FAILURES = (httpx2.UnsupportedProtocol, httpx2.LocalProtocolError, InvalidURI)


class AsyncHttp:
    def __init__(
        self,
        *,
        api_key: str,
        base_url: str,
        transport: httpx2.AsyncBaseTransport | None,
        timeout: float | None,
        max_retries: int,
        stream_idle_timeout: float | None,
        max_reattach_attempts: int,
    ) -> None:
        self._api_key = api_key
        self._ws_base = ws_base(base_url)
        self._timeout = timeout
        self._max_retries = max_retries
        self._idle = stream_idle_timeout
        self._max_reattaches = max_reattach_attempts
        self._client = httpx2.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {api_key}", "User-Agent": USER_AGENT, **platform_headers()},
            timeout=httpx2.Timeout(None),
            # No cap on open connections: httpx2's default pool would hold a 101st open stream back, with no error.
            limits=httpx2.Limits(max_connections=None, max_keepalive_connections=20),
            transport=transport,
            follow_redirects=False,
        )

    async def close(self) -> None:
        await self._client.aclose()

    def deadline(self, timeout: Timeout) -> Deadline:
        """A call's deadline, which a multi-step call shares by passing it on as its steps' `timeout`."""
        if isinstance(timeout, Deadline):
            return timeout
        return Deadline(self._timeout if timeout is None else timeout)

    async def sleep(self, seconds: float) -> None:
        await _sleep(seconds)

    def _api_error(self, operation: str, status: int, raw: bytes, headers: Any) -> KelnApiError:
        return error_from_body(operation, status, raw, headers, secret=self._api_key)

    def _scrub(self, text: str) -> str:
        return scrub(text, self._api_key)

    def _connection_error(self, operation: str, error: BaseException, detail: str = "") -> KelnConnectionError:
        failure = KelnConnectionError(self._scrub(f"Keln {operation} failed: {detail}{type(error).__name__}: {error}"))
        failure.__cause__ = error
        return failure

    async def _attempt(self, operation: str, method: str, path: str, deadline: Deadline, **kw: Any) -> httpx2.Response:
        """One send, answered as far as its headers, for the caller to read and close. A non-2xx raises. The wait for
        the headers has no bound but the caller's deadline."""
        request = self._client.build_request(method, path, timeout=deadline.httpx(), **kw)
        response = await self._client.send(request, stream=True)
        if response.is_success:
            return response
        try:
            raise self._api_error(operation, response.status_code, await response.aread(), response.headers)
        finally:
            await response.aclose()

    async def _retry(self, operation: str, attempt: Callable[[], Awaitable[T]], *, safe: bool, deadline: Deadline) -> T:
        """`attempt`'s answer. Failures go round again only when `safe` says the call can be repeated.

        A `409 idempotency_key_in_use` means the first request with this key is still running, such as a create still
        waiting for its sandbox. The call waits for it to end, as long as `Retry-After` says or with the usual backoff,
        and none of that wait counts against `max_retries`: only the caller's deadline and cancellation end it."""
        tries = in_use = 0
        while True:
            failure: KelnError
            try:
                return await attempt()
            except KelnApiError as e:
                failure, retry_after = e, e.retry_after
                if not safe or not retryable(e):
                    raise
                if e.code == "idempotency_key_in_use":
                    in_use += 1
                    await self._wait(in_use, retry_after, deadline, failure)
                    continue
            except _TRANSPORT_FAILURES as e:
                deadline.check(operation)
                failure, retry_after = self._connection_error(operation, e), None
                if not safe or isinstance(e, _PERMANENT_FAILURES):
                    raise failure from e
            tries += 1
            if tries > self._max_retries:
                raise failure
            await self._wait(tries, retry_after, deadline, failure)

    async def _wait(self, tries: int, retry_after: int | None, deadline: Deadline, failure: KelnError) -> None:
        """Wait before going round again. A wait the caller's `timeout` cannot cover raises `failure` now."""
        seconds = backoff(tries, retry_after)
        left = deadline.left()
        if left is not None and seconds >= left:
            raise failure
        logger.debug("keln: waiting %.1f s before try %d: %s", seconds, tries + 1, type(failure).__name__)
        await self.sleep(seconds)

    # -----------------------------------------------------------------------------------------------------------------
    # api.keln.ai (inference and web): `api_should_retry` and `api_backoff` decide. A call is tried again on a transport
    # failure, a 408, 409, 429 or 5xx, up to `max_retries` times, with the try number in `X-Keln-Retry-Count`.
    # -----------------------------------------------------------------------------------------------------------------

    async def _api_send(
        self,
        operation: str,
        method: str,
        path: str,
        deadline: Deadline,
        retries_taken: int,
        *,
        headers: dict[str, str] | None,
        **kw: Any,
    ) -> httpx2.Response:
        """One send, answered as far as its headers. A non-2xx raises the error named for its status."""
        sent = {"X-Keln-Retry-Count": str(retries_taken), **(headers or {})}
        request = self._client.build_request(method, path, timeout=deadline.httpx(), headers=sent, **kw)
        response = await self._client.send(request, stream=True)
        if response.is_success:
            return response
        try:
            raise self._api_error(operation, response.status_code, await response.aread(), response.headers)
        finally:
            await response.aclose()

    async def _api_retry(self, operation: str, attempt: Callable[[int], Awaitable[T]], deadline: Deadline) -> T:
        retries_taken = 0
        while True:
            failure: KelnError
            try:
                return await attempt(retries_taken)
            except KelnApiError as e:
                if retries_taken >= self._max_retries or e.status is None or not api_should_retry(e.status, e.headers):
                    raise
                failure, wait = e, api_backoff(retries_taken, e.headers)
            except _TRANSPORT_FAILURES as e:
                deadline.check(operation)
                failure = self._connection_error(operation, e)
                if isinstance(e, _PERMANENT_FAILURES) or retries_taken >= self._max_retries:
                    raise failure from e
                wait = api_backoff(retries_taken)
            left = deadline.left()
            if left is not None and wait >= left:
                raise failure
            logger.debug("keln: waiting %.2f s before try %d: %s", wait, retries_taken + 2, type(failure).__name__)
            await self.sleep(wait)
            retries_taken += 1

    async def api_json(
        self,
        operation: str,
        method: str,
        path: str,
        *,
        json: Any = None,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: Timeout = None,
    ) -> KelnObject:
        """A JSON object answer, read whole inside the retries: an answer lost halfway is asked for again."""
        deadline = self.deadline(timeout)

        async def attempt(retries_taken: int) -> KelnObject:
            response = await self._api_send(
                operation, method, path, deadline, retries_taken, headers=headers, json=json, params=params
            )
            try:
                raw = bytearray()
                async for chunk in response.aiter_bytes():
                    deadline.check(operation)
                    raw += chunk
            finally:
                await response.aclose()
            answer = self._api_object(operation, bytes(raw), response.headers)
            capture(response)
            return answer

        return await self._api_retry(operation, attempt, deadline)

    async def api_bytes(
        self,
        operation: str,
        path: str,
        *,
        json: Any,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: Timeout = None,
    ) -> tuple[bytes, Any]:
        """A JSON POST whose answer is not JSON (speech's audio): its body and headers, read whole inside the retries,
        so an answer lost halfway is asked for again."""
        deadline = self.deadline(timeout)

        async def attempt(retries_taken: int) -> tuple[bytes, Any]:
            response = await self._api_send(
                operation, "POST", path, deadline, retries_taken, headers=headers, json=json, params=params
            )
            try:
                raw = bytearray()
                async for chunk in response.aiter_bytes():
                    deadline.check(operation)
                    raw += chunk
            finally:
                await response.aclose()
            capture(response)
            return bytes(raw), response.headers

        return await self._api_retry(operation, attempt, deadline)

    async def api_form(
        self,
        operation: str,
        path: str,
        *,
        form: dict[str, Any],
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: Timeout = None,
    ) -> tuple[bytes, Any]:
        """A multipart POST: `form` is `_files.multipart(...)`, its text fields and its files. The answer's body and
        headers, read whole inside the retries; the files are in memory, so every try sends the same bytes."""
        deadline = self.deadline(timeout)

        async def attempt(retries_taken: int) -> tuple[bytes, Any]:
            response = await self._api_send(
                operation, "POST", path, deadline, retries_taken, headers=headers, params=params, **form
            )
            try:
                raw = bytearray()
                async for chunk in response.aiter_bytes():
                    deadline.check(operation)
                    raw += chunk
            finally:
                await response.aclose()
            capture(response)
            return bytes(raw), response.headers

        return await self._api_retry(operation, attempt, deadline)

    def api_object(self, operation: str, raw: bytes, headers: Any) -> KelnObject:
        """An answer's body as a JSON object, or the error that says it isn't one."""
        return self._api_object(operation, raw, headers)

    def _api_object(self, operation: str, raw: bytes, headers: Any) -> KelnObject:
        try:
            payload = json.loads(raw) if raw else None
        except ValueError:
            payload = None
        if isinstance(payload, dict):
            return KelnObject.construct(payload, request_id(headers))
        raise KelnApiError(
            operation=operation,
            status=None,
            code=None,
            type=None,
            message=f"an answer that is not a JSON object ({len(raw)} bytes)",
            body=self._scrub(raw.decode("utf-8", errors="replace")),
            request_id=request_id(headers),
        )

    async def api_stream(
        self,
        operation: str,
        path: str,
        *,
        json: Any = None,
        form: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: Timeout = None,
    ) -> AsyncStream:
        """A streamed answer to a JSON body, or to a multipart `form` (`_files.multipart(...)`). Opening it retries;
        once it has started, a failure raises."""
        deadline = self.deadline(timeout)
        sent = {"Accept": "text/event-stream", **(headers or {})}
        body = {"json": json} if form is None else form

        async def attempt(retries_taken: int) -> httpx2.Response:
            return await self._api_send(
                operation, "POST", path, deadline, retries_taken, headers=sent, params=params, **body
            )

        response = await self._api_retry(operation, attempt, deadline)
        capture(response)
        return AsyncStream(response, operation=operation, deadline=deadline, secret=self._api_key)

    async def fetch(
        self, operation: str, method: str, path: str, *, safe: bool = False, timeout: Timeout = None, **kw: Any
    ) -> bytes:
        """A whole answer's body."""
        deadline = self.deadline(timeout)

        async def attempt() -> bytes:
            response = await self._attempt(operation, method, path, deadline, **kw)
            try:
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    deadline.check(operation)
                    body += chunk
                return bytes(body)
            finally:
                await response.aclose()

        return await self._retry(operation, attempt, safe=safe, deadline=deadline)

    async def call(
        self, operation: str, method: str, path: str, *, safe: bool = False, timeout: Timeout = None, **kw: Any
    ) -> dict[str, Any]:
        """A JSON answer. A `204` has none, and reads as `{}`."""
        raw = await self.fetch(operation, method, path, safe=safe, timeout=timeout, **kw)
        try:
            payload = json.loads(raw) if raw else {}
        except ValueError:
            payload = None
        if isinstance(payload, dict):
            return payload
        raise KelnApiError(
            operation=operation,
            status=None,
            code=None,
            type=None,
            message=f"an answer that is not a JSON object ({len(raw)} bytes)",
            body=self._scrub(raw.decode("utf-8", errors="replace")),
        )

    async def download(
        self, operation: str, path: str, *, params: dict[str, str], timeout: Timeout = None
    ) -> AsyncGenerator[bytes, None]:
        """A body as it arrives. A failure before the first chunk retries; a later one raises."""
        deadline = self.deadline(timeout)

        async def attempt() -> httpx2.Response:
            return await self._attempt(operation, "GET", path, deadline, params=params)

        response = await self._retry(operation, attempt, safe=True, deadline=deadline)
        try:
            async for chunk in response.aiter_bytes():
                deadline.check(operation)
                yield chunk
        except _TRANSPORT_FAILURES as e:
            deadline.check(operation)
            raise self._connection_error(operation, e) from e
        finally:
            await response.aclose()

    async def follow(
        self,
        sandbox_id: str,
        *,
        body: dict[str, Any] | None = None,
        key: str | None = None,
        command_id: str | None = None,
        last_event_id: str | None = None,
        timeout: Timeout = None,
    ) -> AsyncGenerator[CommandEvent, None]:
        """A command's events up to `exit`: from a streamed start of `body`, or from the command `command_id` names.

        A stream that drops or goes quiet reattaches from the last event with `Last-Event-ID`, so nothing is lost or
        repeated, by the id in the `Keln-Command-Id` header or the `started` event. A command the API has not named yet
        is sent again with the same `Idempotency-Key`, which never runs it twice. `stream_idle_timeout` counts silence
        between a stream's bytes only: the API answers a call to a starting sandbox once it runs, so the wait for a
        stream to open has no bound but the caller's deadline.

        Opening a stream retries as any call that is safe to repeat does, and a failure that outlasts that is final.
        Only a stream that delivers nothing counts against `max_reattach_attempts`. A ping is a delivery, so a long
        quiet command survives any number of drops. An `error` event always raises: the API said why.
        """
        deadline = self.deadline(timeout)
        commands = f"{sandbox_path(sandbox_id)}/commands"
        failures = 0
        while True:
            headers = {"Accept": "text/event-stream"}
            if last_event_id is not None:
                headers["Last-Event-ID"] = last_event_id
            if command_id is None:
                operation = "run command"
                headers["Idempotency-Key"] = str(key)
                attempt = partial(self._attempt, operation, "POST", commands, deadline, json=body, headers=headers)
            else:
                operation = "read command events"
                path = f"{commands}/{quote(command_id, safe='')}/events"
                attempt = partial(self._attempt, operation, "GET", path, deadline, headers=headers)
            try:
                response = await self._retry(operation, attempt, safe=True, deadline=deadline)
            except KelnError as e:
                e.command_id = command_id
                raise
            cause: BaseException = httpx2.RemoteProtocolError("the stream ended before it reported the command's exit")
            try:
                # From the body's first byte on, each read waits at most `stream_idle_timeout`. The transport reads the
                # request's timeouts again when the body's first read starts.
                response.request.extensions["timeout"] = deadline.httpx(self._idle).as_dict()
                command_id = command_id or response.headers.get("keln-command-id")
                decoder = SseDecoder()
                async for chunk in response.aiter_bytes():
                    failures = 0
                    deadline.check(operation, command_id)
                    for sse in decoder.feed(chunk):
                        event = decode_event(sse, secret=self._api_key)
                        if event.type == "error":
                            raise error_from_event(sse.data, secret=self._api_key)
                        last_event_id = event.id or last_event_id
                        command_id = command_id or event.command_id
                        yield event
                        if event.type == "exit":
                            return
            except KelnApiError as e:
                e.command_id = command_id
                raise
            except _TRANSPORT_FAILURES as e:
                deadline.check(operation, command_id)
                cause = e
            finally:
                await response.aclose()
            failures += 1
            detail = f"the connection closed, and {command_id or 'the command'} may still be running: "
            failure = self._connection_error(operation, cause, detail)
            failure.command_id = command_id
            if failures > self._max_reattaches:
                raise failure
            await self._wait(failures, None, deadline, failure)

    async def attach(self, path: str, *, timeout: Timeout = None) -> ClientConnection:
        """A terminal's socket, authorized like every call. A refused upgrade raises the API's answer."""
        operation = "attach to terminal"
        deadline = self.deadline(timeout)

        async def attempt() -> ClientConnection:
            try:
                # Entered, which is how `connect` is meant to be used. The socket's own `close` ends it.
                return await ws_connect(
                    f"{self._ws_base}{path}",
                    additional_headers={"Authorization": f"Bearer {self._api_key}"},
                    user_agent_header=USER_AGENT,
                    open_timeout=deadline.left(),
                    max_size=None,
                    logger=_ws_logger,
                ).__aenter__()
            except InvalidStatus as e:
                r = e.response
                raise self._api_error(operation, r.status_code, bytes(r.body or b""), r.headers) from e
            except OSError as e:  # refused, not resolved, or past `open_timeout`
                raise WebSocketException(f"{type(e).__name__}: {e}") from e

        return await self._retry(operation, attempt, safe=True, deadline=deadline)
