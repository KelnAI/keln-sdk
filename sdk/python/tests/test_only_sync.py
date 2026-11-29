"""What only `Keln` promises: it blocks, with no event loop and no thread of its own."""

from __future__ import annotations

import asyncio
import threading

import pytest

from keln import Keln, KelnTimeoutError


async def test_the_sync_client_works_inside_a_running_event_loop(fake):
    """`asyncio.run` under the hood would refuse to run here."""
    with Keln(api_key=fake.api_key, base_url=fake.base_url, transport=fake.transport) as client:
        with client.sandboxes.create() as sandbox:
            assert sandbox.commands.run("echo hi").stdout == "hi\n"


def test_a_stream_runs_on_the_callers_thread_with_no_event_loop(fake):
    with Keln(api_key=fake.api_key, base_url=fake.base_url, transport=fake.transport) as client:
        sandbox = client.sandboxes.create()
        threads_before = threading.active_count()
        seen = []

        def look(text):
            seen.append((threading.current_thread(), threading.active_count()))
            with pytest.raises(RuntimeError, match="no running event loop"):
                asyncio.get_running_loop()

        sandbox.commands.run("echo hi", on_stdout=look)
    assert seen == [(threading.current_thread(), threads_before)]


def test_a_sync_stream_left_early_closes_when_closed(keln, fake):
    sandbox = keln.sandboxes.create()
    stream = sandbox.commands.stream("sleep 100")
    for _ in stream:
        break
    stream.close()
    assert sandbox.commands.run("echo still fine").stdout == "still fine\n"


def test_a_sync_terminal_read_can_be_bounded(keln, fake):
    sandbox = keln.sandboxes.create()
    terminal = sandbox.terminals.create("cat")
    with terminal.attach() as socket:
        with pytest.raises(KelnTimeoutError):
            socket.recv(timeout=0.02)


def test_two_threads_can_share_a_client(keln, fake):
    sandbox = keln.sandboxes.create()
    out: list[str] = []

    def run(n: int) -> None:
        out.append(sandbox.commands.run(f"echo {n}").stdout)

    threads = [threading.Thread(target=run, args=(n,)) for n in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(out) == [f"{n}\n" for n in range(8)]
