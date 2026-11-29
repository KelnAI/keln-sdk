# Portions adapted from openai-python (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
"""What the SDK raises. Branch on `KelnApiError.code`; messages are for people."""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any

REDACTED = "[redacted]"


def scrub(text: str, secret: str) -> str:
    """`text` with every copy of `secret` replaced, so the API key never reaches an exception."""
    return text.replace(secret, REDACTED) if secret else text


def plain_headers(headers: Any) -> dict[str, str]:
    """`headers` as a plain dict of lowercase names. A header sent more than once keeps every value, joined with `, `.
    This never raises, whichever HTTP or WebSocket library the headers came from."""
    if headers is None:
        return {}
    if hasattr(headers, "raw_items"):
        items = headers.raw_items()
    elif hasattr(headers, "multi_items"):
        items = headers.multi_items()
    else:
        items = headers.items()
    plain: dict[str, str] = {}
    for name, value in items:
        key = str(name).lower()
        plain[key] = f"{plain[key]}, {value}" if key in plain else str(value)
    return plain


class KelnError(Exception):
    """The base of everything the SDK raises. `code` is the field to branch on; messages are for people.

    `command_id` names the command a failure happened to, once the API has named it. That command may still be
    running: it keeps going when its stream drops, and `sandbox.commands.get(command_id).wait()` picks it up again.
    """

    def __init__(self, message: str, *, code: str | None = None, command_id: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.command_id = command_id


class KelnConnectionError(KelnError):
    """A transport failure: the API could not be reached, or a stream dropped and reattaching gave up. On a command
    start, a `command_id` of None means no answer named the command, so whether it ran is not known."""


class KelnTimeoutError(KelnError):
    """The caller's `timeout` ran out. A command it was following keeps running, and `command_id` names it."""


class KelnApiError(KelnError):
    """A non-2xx answer or a stream's `error` event, with the API's error object kept whole.

    `body` is the whole answer as text. `status` is None for an `error` event, where `command_id` names a command
    that may still be running. `request_id` is the API's id for the request, when it sent one: quote it to support.
    A non-2xx answer raises the subclass named for its status (`RateLimitError` for a 429). `headers` holds the
    answer's headers with lowercase names, and a header sent more than once with its values joined by `, `.
    """

    def __init__(
        self,
        *,
        operation: str,
        status: int | None,
        code: str | None,
        type: str | None,
        message: str,
        param: str | None = None,
        retry_after: int | None = None,
        body: str = "",
        command_id: str | None = None,
        request_id: str | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        where = f"HTTP {status}" if status is not None else "stream error event"
        text = f"Keln {operation} failed: {where}{f' {code}' if code else ''}: {message}"
        super().__init__(text, code=code, command_id=command_id)
        self.operation = operation
        self.status = status
        self.type = type
        self.message = message
        self.param = param
        self.retry_after = retry_after
        self.body = body
        self.request_id = request_id
        self.headers = plain_headers(headers)


# One class per status, so `except RateLimitError` catches a 429 and `except InternalServerError` any 5xx.
class BadRequestError(KelnApiError):
    """400."""


class AuthenticationError(KelnApiError):
    """401."""


class PermissionDeniedError(KelnApiError):
    """403."""


class NotFoundError(KelnApiError):
    """404."""


class ConflictError(KelnApiError):
    """409."""


class UnprocessableEntityError(KelnApiError):
    """422."""


class RateLimitError(KelnApiError):
    """429."""


class InternalServerError(KelnApiError):
    """Any 5xx."""


_STATUS_ERRORS: dict[int, type[KelnApiError]] = {
    400: BadRequestError,
    401: AuthenticationError,
    403: PermissionDeniedError,
    404: NotFoundError,
    409: ConflictError,
    422: UnprocessableEntityError,
    429: RateLimitError,
}


def error_class(status: int | None) -> type[KelnApiError]:
    if status is None:
        return KelnApiError
    if status >= 500:
        return InternalServerError
    return _STATUS_ERRORS.get(status, KelnApiError)


def _error_object(text: str) -> dict[str, Any] | None:
    try:
        payload = json.loads(text) if text.strip() else None
    except ValueError:
        return None
    error = payload.get("error") if isinstance(payload, dict) else None
    return error if isinstance(error, dict) else None


def _text(error: dict[str, Any], name: str) -> str | None:
    value = error.get(name)
    return value if isinstance(value, str) else None


def error_from_body(operation: str, status: int, raw: bytes, headers: Any, *, secret: str) -> KelnApiError:
    """The error for a non-2xx answer, whatever its body holds. `secret` is scrubbed: a proxy can echo headers."""
    text = scrub(raw.decode("utf-8", errors="replace"), secret)
    headers = plain_headers(headers)
    try:
        retry_after = int(headers.get("retry-after", ""))
    except ValueError:
        retry_after = None
    request_id = headers.get("x-keln-request-id") or headers.get("x-request-id")
    cls = error_class(status)
    error = _error_object(text)
    if error is None:
        message = text.strip()[:2000] or f"HTTP {status} with an empty body"
        return cls(
            operation=operation,
            status=status,
            code=None,
            type=None,
            message=message,
            retry_after=retry_after,
            body=text,
            request_id=request_id,
            headers=headers,
        )
    return cls(
        operation=operation,
        status=status,
        code=_text(error, "code"),
        type=_text(error, "type"),
        message=str(error.get("message") or ""),
        param=_text(error, "param"),
        retry_after=retry_after,
        body=text,
        request_id=request_id,
        headers=headers,
    )


def error_from_chunk(
    operation: str, data: dict[str, Any], raw: str, *, secret: str, request_id: str | None
) -> KelnApiError:
    """The error a streamed answer ends with after its 200: a chunk carrying `error`, such as Keln's
    `stream_interrupted`. `secret` is scrubbed from every field, as from an HTTP error."""
    error = data.get("error")
    error = error if isinstance(error, dict) else {}

    def field(name: str) -> str | None:
        value = _text(error, name)
        return None if value is None else scrub(value, secret)

    return KelnApiError(
        operation=operation,
        status=None,
        code=field("code"),
        type=field("type"),
        message=field("message") or "An error occurred during streaming",
        param=field("param"),
        body=scrub(raw, secret),
        request_id=request_id,
    )


def error_from_event(data: str, *, secret: str) -> KelnApiError:
    """The error a stream's `error` event carries: the same object as an HTTP error, with no status."""
    text = scrub(data, secret)
    error = _error_object(text) or {}
    return KelnApiError(
        operation="read command events",
        status=None,
        code=_text(error, "code"),
        type=_text(error, "type"),
        message=str(error.get("message") or "an error event without a message"),
        param=_text(error, "param"),
        body=text,
    )
