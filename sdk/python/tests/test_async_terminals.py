"""Terminals and their socket. scripts/unasync.py turns this file into its sync twin."""

from __future__ import annotations

import warnings

import pytest

from keln import KelnApiError, KelnConnectionError, KelnTimeoutError, NotFoundError, __version__

from fake_keln import Fault, abrupt_exit_program, odd_frames_program, printing_program


async def output_of(socket):
    return b"".join([chunk async for chunk in socket])


async def test_create_starts_a_program_and_answers_the_terminal(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("echo hi", cwd="/tmp", env={"A": "1"}, cols=100, rows=30)
    assert (terminal.object, terminal.state, terminal.sandbox_id) == ("terminal", "running", sandbox.id)
    assert (terminal.cols, terminal.rows) == (100, 30)
    assert terminal.id.startswith("term_") and terminal.raw["id"] == terminal.id
    assert fake.requests_to("POST", "/terminals")[0]["json"] == {
        "command": "echo hi", "cwd": "/tmp", "env": {"A": "1"}, "cols": 100, "rows": 30,
    }


async def test_create_takes_argv_or_nothing_for_a_login_shell(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.terminals.create(["echo", "hi"])
    await sandbox.terminals.create()
    assert [r["json"] for r in fake.requests_to("POST", "/terminals")] == [{"argv": ["echo", "hi"]}, {}]


async def test_get_list_refresh_and_kill(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    first = await sandbox.terminals.create("sleep")
    second = await sandbox.terminals.create("sleep")
    assert [t.id for t in await sandbox.terminals.list()] == [first.id, second.id]
    assert (await sandbox.terminals.get(first.id)).id == first.id
    assert await first.kill() is first
    assert first.state == "exited"
    await second.refresh()
    assert second.state == "running"
    await first.kill()


async def test_a_missing_terminal_raises(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    with pytest.raises(KelnApiError) as e:
        await sandbox.terminals.get("term_missing")
    assert e.value.code == "terminal_not_found"


async def test_resize_over_http(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("sleep")
    assert await terminal.resize(120, 40) is terminal
    assert (terminal.cols, terminal.rows) == (120, 40)
    assert fake.requests_to("POST", "/resize")[0]["json"] == {"cols": 120, "rows": 40}


async def test_attach_carries_the_key_and_the_user_agent(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("echo hi")
    socket = await terminal.attach()
    await socket.close()
    (attach,) = fake.ws_attaches
    assert attach["path"] == f"/v1/sandboxes/{sandbox.id}/terminals/{terminal.id}/ws"
    assert attach["headers"]["Authorization"] == f"Bearer {fake.api_key}"
    assert attach["headers"]["User-Agent"] == f"keln-sdk-python/{__version__}"


async def test_output_arrives_as_bytes_and_exit_code_after_it_ends(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("echo hi")
    async with await terminal.attach() as socket:
        assert socket.exit_code is None
        assert await output_of(socket) == b"hi\r\n"
        assert socket.exit_code == 0


async def test_send_types_into_the_terminal(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("read line; echo got:$line")
    async with await terminal.attach() as socket:
        await socket.send(b"hel")
        await socket.send("lö\n")
        assert await output_of(socket) == "hellö\r\ngot:hellö\r\n".encode()
        assert socket.exit_code == 0
    assert fake.only_sandbox().terminals[terminal.id].inputs == [b"hel", "lö\n".encode()]


async def test_a_socket_is_used_without_a_deprecation_warning(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("read line; echo got:$line")
    with warnings.catch_warnings():
        warnings.simplefilter("error", DeprecationWarning)
        async with await terminal.attach() as socket:
            await socket.send("hi\n")
            assert await output_of(socket) == b"hi\r\ngot:hi\r\n"


async def test_a_negative_exit_code_is_a_signed_integer(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("exit -1")
    async with await terminal.attach() as socket:
        await output_of(socket)
        assert socket.exit_code == -1


async def test_resize_frame_is_two_big_endian_shorts(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("read line; echo got:$line")
    async with await terminal.attach() as socket:
        await socket.resize(300, 2)
        await socket.send(b"go\n")
        await output_of(socket)
    held = fake.only_sandbox().terminals[terminal.id]
    assert (held.cols, held.rows) == (300, 2)


async def test_output_written_before_the_attach_arrives(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("echo hi")
    fake.settle()
    async with await terminal.attach() as socket:
        assert await output_of(socket) == b"hi\r\n"


async def test_a_socket_ended_without_an_exit_frame_reads_the_close_reason(akeln, fake):
    fake.exit_frames = False
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("read line; echo got:$line")
    async with await terminal.attach() as socket:
        await socket.send(b"go\n")
        await output_of(socket)
        assert socket.exit_code == 0


async def test_killing_a_terminal_ends_the_iteration_with_no_exit_code(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("sleep")
    async with await terminal.attach() as socket:
        await terminal.kill()
        assert await output_of(socket) == b""
        assert socket.exit_code is None


async def test_text_frames_and_unknown_opcodes_are_ignored(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.terminal_program = odd_frames_program
    terminal = await sandbox.terminals.create()
    async with await terminal.attach() as socket:
        await socket.send(b"go\n")
        assert await output_of(socket) == b"real output"
        assert socket.exit_code == 5


async def test_a_socket_that_drops_raises_and_the_terminal_can_be_attached_again(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("cat")
    fake.ws_drop_after_frames = [1]
    socket = await terminal.attach()
    await socket.send(b"one\n")
    assert await socket.recv() == b"one\r\n"
    with pytest.raises(KelnConnectionError, match="The terminal connection was lost"):
        await socket.recv()
    with pytest.raises(KelnConnectionError, match="closed"):
        await socket.send(b"two\n")
    async with await terminal.attach() as again:
        await again.send(b"two\n")
        assert await again.recv() == b"two\r\n"
        await again.send(b"\x04")
        assert await again.recv() is None
        assert again.exit_code == 0


async def test_a_program_that_ended_with_an_unclean_close_is_an_end_not_a_drop(akeln, fake):
    fake.terminal_program = abrupt_exit_program
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create()
    async with await terminal.attach() as socket:
        await socket.send(b"go\n")
        assert await output_of(socket) == b""
        assert socket.exit_code == 4


async def test_a_drop_the_api_cannot_explain_stays_a_drop(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("cat")
    fake.ws_drop_after_frames = [1]
    socket = await terminal.attach()
    await socket.send(b"one\n")
    await socket.recv()
    fake.faults = [Fault("GET", terminal.id, status=404, code="terminal_not_found")]
    with pytest.raises(KelnConnectionError, match="The terminal connection was lost"):
        await socket.recv()


async def test_recv_with_a_timeout_leaves_the_socket_usable(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("cat")
    async with await terminal.attach() as socket:
        with pytest.raises(KelnTimeoutError):
            await socket.recv(timeout=0.02)
        await socket.send(b"hi\n")
        assert await socket.recv(timeout=5) == b"hi\r\n"
        await socket.send(b"\x04")
        assert await socket.recv(timeout=5) is None


async def test_recv_after_the_end_keeps_answering_none(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("exit 3")
    async with await terminal.attach() as socket:
        await output_of(socket)
        assert await socket.recv() is None
        assert socket.exit_code == 3


async def test_a_refused_upgrade_raises_the_apis_answer(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("sleep")
    fake.ws_refusals = [(404, "terminal_not_found")]
    with pytest.raises(KelnApiError) as e:
        await terminal.attach()
    assert (e.value.status, e.value.code) == (404, "terminal_not_found")
    assert '"terminal_not_found"' in e.value.body


async def test_a_refusal_that_repeats_a_header_raises_the_apis_answer(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("sleep")
    fake.ws_refusals = [(404, "terminal_not_found")]
    fake.ws_refusal_headers = [("Set-Cookie", "a=1"), ("Set-Cookie", "b=2"), ("Retry-After", "1"), ("Retry-After", "2")]
    with pytest.raises(NotFoundError) as e:
        await terminal.attach()
    assert (e.value.status, e.value.code) == (404, "terminal_not_found")
    assert e.value.headers["set-cookie"] == "a=1, b=2", "a repeated header keeps every value"
    assert e.value.retry_after is None, "two values are no one number of seconds"


async def test_an_upgrade_that_is_safe_to_repeat_retries(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("echo hi")
    fake.ws_refusals = [(429, "too_many_streams"), (503, "temporarily_unavailable")]
    async with await terminal.attach() as socket:
        assert await output_of(socket) == b"hi\r\n"
    assert len(fake.ws_attaches) == 3


async def test_a_frame_past_the_librarys_default_limit_arrives_whole(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    big = b"x" * (2 * 1024 * 1024)
    fake.terminal_program = printing_program(big)
    terminal = await sandbox.terminals.create()
    async with await terminal.attach() as socket:
        await socket.send(b"go\n")
        assert await output_of(socket) == big


async def test_a_timeout_bounds_the_attach_and_not_the_socket(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("sleep")
    fake.ws_delay = 0.5
    with pytest.raises(KelnTimeoutError):
        await terminal.attach(timeout=0.02)
    fake.ws_delay = 0.0
    async with await terminal.attach(timeout=5) as socket:
        with pytest.raises(KelnTimeoutError):
            await socket.recv(timeout=0.02)


async def test_an_unreachable_socket_raises_a_connection_error(options, fake, akeln):
    sandbox = await akeln.sandboxes.create()
    terminal = await sandbox.terminals.create("sleep")
    akeln._http._ws_base, akeln._http._max_retries = "ws://127.0.0.1:9", 1
    with pytest.raises(KelnConnectionError):
        await terminal.attach()
