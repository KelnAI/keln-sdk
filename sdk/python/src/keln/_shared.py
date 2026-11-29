# Portions adapted from openai-python (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
"""What the async and sync clients share: everything here is free of I/O."""

from __future__ import annotations

import email.utils
import math
import platform
import random
import sys
import time
import uuid
from collections.abc import Mapping
from contextvars import ContextVar
from functools import cache
from urllib.parse import quote

import httpx2

from ._errors import KelnApiError, KelnTimeoutError
from ._version import __version__

DEFAULT_BASE_URL = "https://sandbox.keln.ai"
DEFAULT_API_URL = "https://api.keln.ai"
USER_AGENT = f"keln-sdk-python/{__version__}"
# The Sandbox API's retry budget.
DEFAULT_MAX_RETRIES = 5
# A stream silent for this long counts as a dead connection: the API sends a ping while a stream is idle.
DEFAULT_STREAM_IDLE_TIMEOUT_S = 45.0
DEFAULT_MAX_REATTACH_ATTEMPTS = 5
# asyncio can run a timer up to the clock's resolution before it is due, so a socket timeout that fires that early
# still counts as the call's timeout.
CLOCK_SLACK = 2 * time.get_clock_info("monotonic").resolution


class Deadline:
    """A call's `timeout`: one moment that every request, retry and wait in the call shares."""

    def __init__(self, seconds: float | None) -> None:
        self._at = None if seconds is None else time.monotonic() + seconds

    def left(self) -> float | None:
        return None if self._at is None else max(self._at - time.monotonic(), 0.0)

    def check(self, operation: str, command_id: str | None = None) -> None:
        """Raise `KelnTimeoutError` once the call's time is spent: less is left than the clock can tell apart."""
        if self._at is not None and self._at - time.monotonic() <= CLOCK_SLACK:
            raise KelnTimeoutError(f"Keln {operation} ran past its timeout", command_id=command_id)

    def httpx(self, idle: float | None = None) -> httpx2.Timeout:
        """The socket waits for one send: what is left of the call, and at most `idle` between a stream's bytes."""
        left = self.left()
        read = left if idle is None else idle if left is None else min(left, idle)
        return httpx2.Timeout(connect=left, read=read, write=left, pool=left)


def backoff(attempt: int, retry_after: int | None = None) -> float:
    """Seconds before try number `attempt`: what `Retry-After` says, else 0.5, 1, 2, 4, then 5 each."""
    if retry_after is not None:
        return float(max(retry_after, 0))
    return min(0.5 * 2.0 ** (attempt - 1), 5.0)


def retryable(error: KelnApiError) -> bool:
    return error.status in (429, 502, 503) or error.code == "idempotency_key_in_use"


# ---------------------------------------------------------------------------------------------------------------------
# api.keln.ai: how every inference and web call retries, and what each request says about where it runs.
# ---------------------------------------------------------------------------------------------------------------------

DEFAULT_API_MAX_RETRIES = 2
INITIAL_RETRY_DELAY = 0.5
MAX_RETRY_DELAY = 8.0
MAX_RETRY_AFTER_DELAY = 2 * 60


def parse_retry_after(headers: Mapping[str, str] | None) -> float | None:
    """The seconds the API asked to wait (`retry-after-ms`, then `retry-after` as seconds or a date), or None."""
    if headers is None:
        return None
    # `retry-after-ms` wins over `retry-after`, and either may hold a fraction.
    for header, divisor in (("retry-after-ms", 1000), ("retry-after", 1)):
        value = headers.get(header)
        if value is None:
            continue
        try:
            delay = float(value)
        except ValueError:
            continue
        if delay == math.inf and value.strip().lower() not in ("inf", "+inf", "infinity", "+infinity"):
            # A number too large for a float asks for more than two minutes. It is not the word `inf`, so answer a
            # wait past the limit, which refuses the retry, rather than nothing, which would wait the default.
            return MAX_RETRY_AFTER_DELAY + 1
        return delay / divisor
    # Else `retry-after` may hold an HTTP date.
    retry_header = headers.get("retry-after")
    try:
        retry_date_tuple = email.utils.parsedate_tz(retry_header)  # type: ignore[arg-type]
        if retry_date_tuple is None:
            return None
        retry_date = email.utils.mktime_tz(retry_date_tuple)
    except (TypeError, ValueError, OverflowError, OSError):
        return None
    return float(retry_date - time.time())


def api_backoff(retries_taken: int, headers: Mapping[str, str] | None = None) -> float:
    """Seconds before the next try: the API's own delay up to two minutes, else 0.5 s doubling to 8 s less up to 25%."""
    retry_after = parse_retry_after(headers)
    if retry_after is not None and math.isfinite(retry_after) and 0 < retry_after <= MAX_RETRY_AFTER_DELAY:
        return retry_after
    # Past about a thousand tries, two to that power no longer fits in a float.
    nb_retries = min(retries_taken, 1000)
    sleep_seconds = min(INITIAL_RETRY_DELAY * pow(2.0, nb_retries), MAX_RETRY_DELAY)
    # Up to a quarter less, at random, so many clients waiting at once spread out.
    jitter = 1 - 0.25 * random.random()
    timeout = sleep_seconds * jitter
    return timeout if timeout >= 0 else 0


def api_should_retry(status: int, headers: Mapping[str, str] | None = None) -> bool:
    """Whether a non-2xx answer is tried again. `x-should-retry` from the API decides first: `true` tries again, even
    past a long `Retry-After`, and `false` never does. Without it: a 408, 409, 429 or any 5xx, unless `Retry-After`
    asks for more than two minutes."""
    headers = headers or {}
    should_retry_header = headers.get("x-should-retry")
    if should_retry_header == "true":
        return True
    if should_retry_header == "false":
        return False
    retry_after = parse_retry_after(headers)
    if retry_after is not None and math.isfinite(retry_after) and retry_after > MAX_RETRY_AFTER_DELAY:
        return False
    # 408, 409, 429 and any 5xx.
    return status in (408, 409, 429) or status >= 500


def get_platform() -> str:
    try:
        system = platform.system().lower()
        platform_name = platform.platform().lower()
    except Exception:
        return "Unknown"
    if "iphone" in platform_name or "ipad" in platform_name:
        return "iOS"
    if system == "darwin":
        return "MacOS"
    if system == "windows":
        return "Windows"
    if "android" in platform_name:
        return "Android"
    if system == "freebsd":
        return "FreeBSD"
    if system == "openbsd":
        return "OpenBSD"
    if system == "linux":
        try:
            distro_id = platform.freedesktop_os_release().get("ID", "").lower()
        except OSError:
            # A host without an os-release file still reports Linux.
            distro_id = ""
        if distro_id == "freebsd":
            return "FreeBSD"
        if distro_id == "openbsd":
            return "OpenBSD"
        return "Linux"
    if platform_name:
        return f"Other:{platform_name}"
    return "Unknown"


def get_architecture() -> str:
    try:
        machine = platform.machine().lower()
    except Exception:
        return "unknown"
    if machine in ("arm64", "aarch64"):
        return "arm64"
    if machine == "arm":
        return "arm"
    if machine == "x86_64":
        return "x64"
    if sys.maxsize <= 2**32:
        return "x32"
    if machine:
        return f"other:{machine}"
    return "unknown"


def _python_runtime() -> str:
    try:
        return platform.python_implementation()
    except Exception:
        return "unknown"


def _python_version() -> str:
    try:
        return platform.python_version()
    except Exception:
        return "unknown"


@cache
def platform_headers() -> dict[str, str]:
    """What every request says about the SDK and where it runs."""
    return {
        "X-Keln-Lang": "python",
        "X-Keln-Package-Version": __version__,
        "X-Keln-OS": get_platform(),
        "X-Keln-Arch": get_architecture(),
        "X-Keln-Runtime": _python_runtime(),
        "X-Keln-Runtime-Version": _python_version(),
    }


def request_id(headers: Mapping[str, str] | None) -> str | None:
    """The API's id for a request: `x-keln-request-id`, else `x-request-id`."""
    if headers is None:
        return None
    return headers.get("x-keln-request-id") or headers.get("x-request-id")


def new_idempotency_key() -> str:
    return f"keln-sdk-{uuid.uuid4().hex}"


def ws_base(base_url: str) -> str:
    """`https://h` becomes `wss://h`, `http://h` becomes `ws://h`."""
    return base_url.replace("https://", "wss://", 1).replace("http://", "ws://", 1)


def sandbox_path(sandbox_id: str) -> str:
    return f"/v1/sandboxes/{quote(sandbox_id, safe='')}"


def image_path(image_id: str) -> str:
    return f"/v1/images/{quote(image_id, safe='')}"


def drop_none(**fields: object) -> dict[str, object]:
    """A request body: the fields the caller set, so every other field takes the API's default."""
    return {k: dict(v) if isinstance(v, Mapping) else v for k, v in fields.items() if v is not None}


# While a `with_raw_response` call runs (`_async/raw.py`), the HTTP response each of its answers came in, in order. A
# context variable, so calls on other tasks or threads keep their own.
captured_responses: ContextVar[list[httpx2.Response] | None] = ContextVar("keln_captured_responses", default=None)


def capture(response: httpx2.Response) -> None:
    """Keep `response`, the one an answer came in, for the `with_raw_response` call running, if one is."""
    seen = captured_responses.get()
    if seen is not None:
        seen.append(response)
