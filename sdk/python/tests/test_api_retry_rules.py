# Portions adapted from openai-python (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
"""The retry rules of api.keln.ai calls. The tables pin each `Retry-After` form to its wait and its verdict: seconds,
milliseconds, an HTTP date, and the values that are no wait at all."""

from __future__ import annotations

from unittest import mock

import pytest

from keln._shared import api_backoff, api_should_retry, parse_retry_after, platform_headers

MAX_RETRIES = 3  # the retry limit; each row's `remaining_retries` is `MAX_RETRIES - retries_taken`


@pytest.mark.parametrize(
    "remaining_retries,retry_after,timeout",
    [
        [3, "20", 20],
        [3, "0", 0.5],
        [3, "-10", 0.5],
        [3, "60", 60],
        [3, "61", 61],
        [3, "120", 120],
        [3, "121", 0.5],
        [3, "Fri, 29 Sep 2023 16:26:57 GMT", 20],
        [3, "Fri, 29 Sep 2023 16:26:37 GMT", 0.5],
        [3, "Fri, 29 Sep 2023 16:26:27 GMT", 0.5],
        [3, "Fri, 29 Sep 2023 16:27:37 GMT", 60],
        [3, "Fri, 29 Sep 2023 16:27:38 GMT", 61],
        [3, "Fri, 29 Sep 2023 16:28:37 GMT", 120],
        [3, "Fri, 29 Sep 2023 16:28:38 GMT", 0.5],
        [3, "99999999999999999999999999999999999", 0.5],
        [3, "inf", 0.5],
        [3, "nan", 0.5],
        [3, "Zun, 29 Sep 2023 16:26:27 GMT", 0.5],
        [3, "Fri, 29 Sep 100000 16:26:57 GMT", 0.5],
        [3, "", 0.5],
        [2, "", 0.5 * 2.0],
        [1, "", 0.5 * 4.0],
        [-1100, "", 8],  # test large number potentially overflowing
    ],
)
@mock.patch("time.time", mock.MagicMock(return_value=1696004797))
def test_parse_retry_after_header(remaining_retries: int, retry_after: str, timeout: float) -> None:
    calculated = api_backoff(MAX_RETRIES - remaining_retries, {"retry-after": retry_after})
    assert calculated == pytest.approx(timeout, 0.5 * 0.875)


@pytest.mark.parametrize(
    "headers,should_retry",
    [
        [{"retry-after": "120"}, True],
        [{"retry-after": "121"}, False],
        [{"retry-after-ms": "120000"}, True],
        [{"retry-after-ms": "120001"}, False],
        [{"retry-after": "Fri, 29 Sep 2023 16:28:37 GMT"}, True],
        [{"retry-after": "Fri, 29 Sep 2023 16:28:38 GMT"}, False],
    ],
)
@mock.patch("time.time", mock.MagicMock(return_value=1696004797))
def test_retry_after_max_delay(headers: dict[str, str], should_retry: bool) -> None:
    assert api_should_retry(429, headers) is should_retry


def test_milliseconds_win_over_seconds():
    assert parse_retry_after({"retry-after-ms": "250", "retry-after": "9"}) == 0.25
    assert parse_retry_after({}) is None
    assert parse_retry_after(None) is None


@pytest.mark.parametrize(
    "status,retried",
    [(400, False), (401, False), (402, False), (403, False), (404, False), (408, True), (409, True), (413, False),
     (422, False), (429, True), (500, True), (502, True), (503, True), (504, True), (529, True)],
)
def test_which_statuses_are_tried_again(status: int, retried: bool):
    assert api_should_retry(status, {}) is retried


def test_the_server_can_say_yes_or_no():
    assert api_should_retry(400, {"x-should-retry": "true"}) is True
    assert api_should_retry(503, {"x-should-retry": "false"}) is False


def test_x_should_retry_decides_before_a_long_retry_after():
    assert api_should_retry(503, {"x-should-retry": "true", "retry-after": "300"}) is True
    assert api_should_retry(503, {"x-should-retry": "true", "retry-after-ms": "300000"}) is True
    assert api_should_retry(429, {"x-should-retry": "false", "retry-after": "1"}) is False
    assert 0.375 <= api_backoff(0, {"retry-after": "300"}) <= 0.5, "the usual backoff, not the long wait"


def test_the_wait_has_jitter_and_doubles_to_eight_seconds():
    waits = [api_backoff(0) for _ in range(200)]
    assert all(0.375 <= w <= 0.5 for w in waits) and len(set(waits)) > 1, "0.5 s less up to 25%, never the same"
    assert all(6.0 <= api_backoff(n) <= 8.0 for n in (4, 5, 50)), "capped at 8 s"


def test_platform_headers_name_the_sdk_and_where_it_runs():
    h = platform_headers()
    assert set(h) == {
        "X-Keln-Lang",
        "X-Keln-Package-Version",
        "X-Keln-OS",
        "X-Keln-Arch",
        "X-Keln-Runtime",
        "X-Keln-Runtime-Version",
    }
    assert h["X-Keln-Lang"] == "python"
