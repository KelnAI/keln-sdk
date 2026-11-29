from __future__ import annotations

import asyncio
import os
import sys
import time
from typing import Any

import pytest

import keln._async.http
import keln._sync.http

sys.path.insert(0, os.path.dirname(__file__))

from fake_keln import FakeKeln  # noqa: E402


@pytest.fixture
def fake():
    f = FakeKeln()
    f.start()
    try:
        yield f
    finally:
        f.stop()


@pytest.fixture(params=["transport", "socket"])
def options(request: pytest.FixtureRequest, fake: FakeKeln) -> dict[str, Any]:
    """How a test's client reaches the fake: through an injected transport, and over a real socket."""
    if request.param == "transport":
        return {"api_key": fake.api_key, "base_url": fake.base_url, "transport": fake.transport}
    return {"api_key": fake.api_key, "base_url": fake.serve_http()}


@pytest.fixture
async def akeln(options: dict[str, Any], fake: FakeKeln):
    client = keln.AsyncKeln(**options)
    client._http._ws_base = fake.base_url.replace("http://", "ws://")
    yield client
    await client.close()


@pytest.fixture(name="keln")
def keln_fixture(options: dict[str, Any], fake: FakeKeln):
    client = keln.Keln(**options)
    client._http._ws_base = fake.base_url.replace("http://", "ws://")
    yield client
    client.close()


@pytest.fixture(autouse=True)
def sleeps(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Retry waits are real seconds in use. The tests record them and wait next to nothing. Against a live API the waits
    stay real."""
    recorded: list[float] = []
    if request.node.get_closest_marker("live"):
        return recorded

    async def async_sleep(seconds: float) -> None:
        recorded.append(seconds)
        await asyncio.sleep(0.0005)

    def sync_sleep(seconds: float) -> None:
        recorded.append(seconds)
        time.sleep(0.0005)

    monkeypatch.setattr(keln._async.http, "_sleep", async_sleep)
    monkeypatch.setattr(keln._sync.http, "_sleep", sync_sleep)
    return recorded
