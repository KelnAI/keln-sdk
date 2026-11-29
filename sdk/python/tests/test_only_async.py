"""What only `AsyncKeln` does: task cancellation, async callbacks, async uploads, many streams at once, a socket that
follows a redirect, and timers that fire early on a coarse clock."""

from __future__ import annotations

import asyncio
import json

import anyio
import httpx2
import pytest
from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.http11 import Response

import keln._shared
from keln import AsyncKeln, KelnTimeoutError, NotFoundError

from fake_keln import CmdResult, Fault


async def until(condition):
    while not condition():
        await asyncio.sleep(0.001)


async def test_cancelling_a_run_ends_the_wait_and_leaves_the_command_running(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    run = asyncio.create_task(sandbox.commands.run("sleep 100"))
    await until(lambda: fake.only_sandbox().commands)
    await asyncio.sleep(0.01)
    run.cancel()
    with pytest.raises(asyncio.CancelledError):
        await run
    (command,) = fake.only_sandbox().commands.values()
    assert command.exited is False and command.killed is False


async def test_asyncio_timeout_ends_a_stream(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.05):
            async for _ in sandbox.commands.stream("sleep 100"):
                pass


async def test_cancelling_during_a_retry_wait_ends_the_call(options, fake, monkeypatch):
    forever = asyncio.Event()

    async def sleep_forever(seconds):
        await forever.wait()

    monkeypatch.setattr("keln._async.http._sleep", sleep_forever)
    fake.faults = [Fault("GET", "/sandbox-templates", status=503, code="temporarily_unavailable", times=99)]
    async with AsyncKeln(**options) as client:
        call = asyncio.create_task(client.templates.list())
        await until(lambda: fake.requests)
        await asyncio.sleep(0.01)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call
    assert len(fake.requests) == 1


async def test_cancelling_a_call_the_api_is_holding_ends_it(akeln, fake):
    fake.faults = [Fault("GET", "/sandbox-templates", status=None, hold=30.0)]
    call = asyncio.create_task(akeln.templates.list())
    await until(lambda: fake.requests)
    call.cancel()
    with pytest.raises(asyncio.CancelledError):
        await call


async def test_cancelling_a_create_during_the_wait_stops_the_sandbox(akeln, fake):
    fake.start_mode, fake.starting_polls = "starting", 10**9
    create = asyncio.create_task(akeln.sandboxes.create())
    await until(lambda: fake.requests_to("GET"))
    create.cancel()
    with pytest.raises(asyncio.CancelledError):
        await create
    assert fake.only_sandbox().state == "stopped"


async def test_a_second_cancel_cannot_undo_the_stop(akeln, fake):
    fake.start_mode, fake.starting_polls = "starting", 10**9
    fake.faults = [Fault("DELETE", "", hold=0.05, only_holds=True)]
    create = asyncio.create_task(akeln.sandboxes.create())
    await until(lambda: fake.requests_to("GET"))
    create.cancel()
    await until(lambda: fake.requests_to("DELETE"))
    create.cancel()
    with pytest.raises(asyncio.CancelledError):
        await create
    await until(lambda: fake.only_sandbox().state == "stopped")


async def test_leaving_a_block_under_an_anyio_cancel_scope_still_stops_the_sandbox(fake):
    """An anyio cancel scope cancels again at every await until it exits, so the stop must not be cancelled."""
    async with AsyncKeln(api_key=fake.api_key, base_url=fake.serve_http()) as client:
        with anyio.move_on_after(0.3):
            async with await client.sandboxes.create() as sandbox:
                await sandbox.commands.run("sleep 100")
        for _ in range(500):
            if fake.only_sandbox().state == "stopped":
                break
            await asyncio.sleep(0.01)
    assert fake.only_sandbox().state == "stopped"
    assert len(fake.requests_to("DELETE")) == 1


async def test_cancelling_a_create_that_waits_for_a_key_in_use_ends_it(options, fake, monkeypatch):
    forever = asyncio.Event()

    async def sleep_forever(seconds):
        await forever.wait()

    monkeypatch.setattr("keln._async.http._sleep", sleep_forever)
    fake.faults = [Fault("POST", "/v1/sandboxes", status=409, code="idempotency_key_in_use", times=10**6)]
    async with AsyncKeln(**options) as client:
        create = asyncio.create_task(client.sandboxes.create())
        await until(lambda: fake.requests)
        await asyncio.sleep(0.01)
        create.cancel()
        with pytest.raises(asyncio.CancelledError):
            await create
    assert len(fake.requests) == 1


async def test_a_socket_redirected_to_another_host_leaves_the_key_behind(fake):
    """The HTTP calls never follow a redirect. A socket's upgrade does, and the key must not go with it."""
    seen: list[str | None] = []
    refusal = b'{"error": {"type": "not_found_error", "code": "terminal_not_found", "message": "No such terminal."}}'

    async def other_host(connection, request):
        seen.append(request.headers.get("Authorization"))
        return Response(404, "Not Found", Headers([("Content-Type", "application/json")]), refusal)

    async def handler(ws):
        await ws.close()

    async with serve(handler, "127.0.0.1", 0, process_request=other_host) as other:
        other_port = next(iter(other.sockets)).getsockname()[1]

        async def redirect(connection, request):
            return Response(302, "Found", Headers([("Location", f"ws://127.0.0.1:{other_port}/elsewhere")]), b"")

        async with serve(handler, "127.0.0.1", 0, process_request=redirect) as api:
            api_port = next(iter(api.sockets)).getsockname()[1]
            async with AsyncKeln(api_key=fake.api_key, base_url=f"http://127.0.0.1:{api_port}",
                                 transport=fake.transport) as client:
                sandbox = await client.sandboxes.create()
                terminal = await sandbox.terminals.create("sleep")
                with pytest.raises(NotFoundError):
                    await terminal.attach()
    assert seen == [None], "the other host got the API key"


async def test_cancelling_a_snapshot_during_the_wait_deletes_the_image(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 10**9
    save = asyncio.create_task(sandbox.snapshot())
    await until(lambda: any(r["method"] == "GET" and r["path"].startswith("/v1/images/") for r in fake.requests))
    save.cancel()
    with pytest.raises(asyncio.CancelledError):
        await save
    await until(lambda: fake.images == {})


async def test_cancelling_an_image_wait_leaves_the_image_alone(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 10**9
    image = await sandbox.snapshot(wait=False)
    waiting = asyncio.create_task(image.wait())
    await until(lambda: fake.requests_to("GET", image.id))
    waiting.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiting
    assert fake.only_image().state == "creating"
    assert fake.requests_to("DELETE") == []


async def test_cancelling_recv_loses_no_output(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("cat")
    async with await terminal.attach() as socket:
        waiting = asyncio.create_task(socket.recv())
        await asyncio.sleep(0.01)
        waiting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiting
        await socket.send(b"hi\n")
        assert await socket.recv() == b"hi\r\n"


async def test_a_callback_may_be_a_coroutine_function(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    seen = []

    async def collect(text):
        await asyncio.sleep(0)
        seen.append(text)

    await sandbox.commands.run("echo hi", on_stdout=collect)
    assert seen == ["hi\n"]


async def test_write_takes_an_async_iterable(akeln, fake):
    sandbox = await akeln.sandboxes.create()

    async def chunks():
        yield b"one"
        await asyncio.sleep(0)
        yield b"two"

    await sandbox.files.write("/tmp/x", chunks())
    assert fake.only_sandbox().files["/tmp/x"] == b"onetwo"


async def test_a_stream_left_early_closes_when_closed(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    stream = sandbox.commands.stream("sleep 100")
    async for _ in stream:
        break
    await stream.aclose()
    assert (await sandbox.commands.run("echo still fine")).stdout == "still fine\n"


async def test_more_open_streams_than_the_http_librarys_default_pool(akeln, fake):
    """More streams at once than the HTTP library's default pool of 100: none is held back."""
    sandbox = await akeln.sandboxes.create()
    fake.handlers.append(lambda sbx, cmd: CmdResult(hang=True))
    commands = fake.only_sandbox().commands
    runs = [asyncio.create_task(sandbox.commands.run("whatever")) for _ in range(120)]
    await until(lambda: len(commands) == 120)
    for command in list(commands.values()):
        command.finish(0)
    assert {r.exit_code for r in await asyncio.gather(*runs)} == {0}


async def test_with_raw_response_calls_at_once_each_get_their_own_response():
    """The first call's answer arrives first and the last call's last, with a plain call between them: each call
    still gets its own response."""

    async def handler(request: httpx2.Request) -> httpx2.Response:
        model = json.loads(request.content)["model"]
        await asyncio.sleep(0.05 if model == "slow" else 0)
        answer = {"id": model, "object": "chat.completion", "model": model, "choices": []}
        return httpx2.Response(200, json=answer, headers={"x-keln-mode": model})

    messages = [{"role": "user", "content": "hi"}]
    async with AsyncKeln(api_key="kn-test-key", transport=httpx2.MockTransport(handler)) as client:
        fast, plain, slow = await asyncio.gather(
            client.chat.completions.with_raw_response.create(model="fast", messages=messages),
            client.chat.completions.create(model="plain", messages=messages),
            client.chat.completions.with_raw_response.create(model="slow", messages=messages),
        )
    assert (slow.headers["x-keln-mode"], slow.parse().id) == ("slow", "slow")
    assert (fast.headers["x-keln-mode"], fast.parse().id) == ("fast", "fast")
    assert plain.id == "plain"


class _EarlyTimer(httpx2.AsyncBaseTransport):
    """A transport whose read timeout fires `early` seconds before it is due, as asyncio's timers do on a clock that
    reports a coarse resolution (1 ms on some systems)."""

    def __init__(self, inner: httpx2.AsyncBaseTransport, early: float) -> None:
        self.inner, self.early = inner, early

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        read = request.extensions.get("timeout", {}).get("read")
        due = None if read is None else max(read - self.early, 0.0)
        try:
            return await asyncio.wait_for(self.inner.handle_async_request(request), due)
        except TimeoutError:
            raise httpx2.ReadTimeout("fired early", request=request) from None


async def test_a_read_timeout_that_fires_early_on_a_coarse_clock_is_still_the_calls_timeout(fake, monkeypatch):
    # A clock that tells 50 ms apart (a slack of twice that), and a read timeout that fires 40 ms before it is due.
    monkeypatch.setattr(keln._shared, "CLOCK_SLACK", 0.1)
    fake.faults = [Fault("GET", "/sandbox-templates", status=None, hold=30.0)]
    client = AsyncKeln(api_key=fake.api_key, base_url=fake.base_url, transport=_EarlyTimer(fake.transport, early=0.04))
    try:
        with pytest.raises(KelnTimeoutError):
            await client.templates.list(timeout=0.3)
    finally:
        await client.close()
