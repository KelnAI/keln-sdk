"""Commands and their streams. scripts/unasync.py turns this file into its sync twin."""

from __future__ import annotations

import pytest

from keln import AsyncKeln, KelnApiError, KelnConnectionError, KelnTimeoutError

from fake_keln import CmdResult, Fault

SIX_LINES = b"".join(b"line %d\n" % n for n in range(6))


def prints(fake, result):
    fake.handlers.append(lambda sbx, cmd: result)


async def events_of(stream):
    return [event async for event in stream]


def assert_each_line_once(events):
    """Nothing lost, nothing repeated: every id exactly once, in order, and every line exactly once."""
    ids = [int(e.id) for e in events]
    assert ids == list(range(1, len(ids) + 1)), ids
    assert b"".join(e.data for e in events if e.type == "stdout") == SIX_LINES


# --------------------------------------------------------------------------------------------------------------- run


async def test_run_waits_for_the_exit_and_returns_its_output(akeln, fake):
    prints(fake, CmdResult(stdout=b"one\ntwo\n", stderr=b"warn\n"))
    sandbox = await akeln.sandboxes.create()
    result = await sandbox.commands.run("whatever")
    assert (result.stdout, result.stderr, result.exit_code) == ("one\ntwo\n", "warn\n", 0)
    assert result.id == next(iter(fake.only_sandbox().commands))
    assert (result.exit_signal, result.oom_killed) == (None, False)


async def test_a_non_zero_exit_is_a_result_not_an_exception(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    assert (await sandbox.commands.run("exit 3")).exit_code == 3
    result = await sandbox.commands.run("nosuchprogram")
    assert result.exit_code == 127 and "not found" in result.stderr


async def test_run_reports_a_signal_and_an_oom_kill(akeln, fake):
    prints(fake, CmdResult(exit_code=None, signal=9, oom_killed=True))
    sandbox = await akeln.sandboxes.create()
    result = await sandbox.commands.run("whatever")
    assert (result.exit_code, result.exit_signal, result.oom_killed) == (None, 9, True)


async def test_a_string_is_a_shell_line_and_a_list_is_argv(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.commands.run("echo hi")
    await sandbox.commands.run(["echo", "hi"])
    bodies = [r["json"] for r in fake.requests_to("POST", "/commands")]
    assert bodies == [{"command": "echo hi"}, {"argv": ["echo", "hi"]}]


async def test_options_reach_the_api_and_timeout_s_is_passed_through(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.commands.run("echo hi", cwd="/tmp", env={"A": "1"}, user="root", timeout_s=5, stdin=True)
    assert fake.requests_to("POST", "/commands")[0]["json"] == {
        "command": "echo hi", "cwd": "/tmp", "env": {"A": "1"}, "user": "root", "timeout_s": 5, "stdin": True,
    }


async def test_callbacks_see_the_same_text_the_result_holds_as_it_arrives(akeln, fake):
    prints(fake, CmdResult(stdout=b"one\ntwo\n", stderr=b"warn\n"))
    sandbox = await akeln.sandboxes.create()
    out, err = [], []
    result = await sandbox.commands.run("whatever", on_stdout=out.append, on_stderr=err.append)
    assert out == ["one\n", "two\n"] and err == ["warn\n"]
    assert ("".join(out), "".join(err)) == (result.stdout, result.stderr)


async def test_a_character_split_across_two_events_stays_whole(akeln, fake):
    euro = "€".encode()
    prints(fake, CmdResult(steps=[(0, "stdout", b"a" + euro[:1]), (0.01, "stdout", euro[1:] + b"b")]))
    sandbox = await akeln.sandboxes.create()
    seen = []
    result = await sandbox.commands.run("whatever", on_stdout=seen.append)
    assert result.stdout == "a€b"
    assert "".join(seen) == "a€b"


async def test_output_that_ends_inside_a_character_still_ends_whole(akeln, fake):
    prints(fake, CmdResult(stdout="a€".encode()[:-1]))
    sandbox = await akeln.sandboxes.create()
    seen = []
    result = await sandbox.commands.run("whatever", on_stdout=seen.append)
    assert result.stdout == "a\ufffd"
    assert "".join(seen) == result.stdout


async def test_a_callback_that_raises_stops_the_run_and_stays_the_exception(akeln, fake):
    sandbox = await akeln.sandboxes.create()

    def boom(text):
        raise ValueError("mine")

    with pytest.raises(ValueError, match="mine"):
        await sandbox.commands.run("echo hi", on_stdout=boom)


async def test_output_has_no_cap_of_ours(akeln, fake):
    line = b"x" * 16383 + b"\n"
    prints(fake, CmdResult(stdout=line * 1500))
    sandbox = await akeln.sandboxes.create()
    assert len((await sandbox.commands.run("whatever")).stdout) == 1500 * 16384


# ------------------------------------------------------------------------------------------------------------ stream


async def test_stream_iterates_started_output_and_exit(akeln, fake):
    prints(fake, CmdResult(stdout=b"out\n", stderr=b"err\n", exit_code=2))
    sandbox = await akeln.sandboxes.create()
    events = await events_of(sandbox.commands.stream("whatever"))
    assert [e.type for e in events] == ["started", "stdout", "stderr", "exit"]
    assert [e.id for e in events] == ["1", "2", "3", "4"]
    started, out, err, end = events
    assert started.command_id.startswith("cmd_") and started.pid
    assert (out.data, err.data) == (b"out\n", b"err\n")
    assert out.ts is not None and out.raw["ts"] == out.ts
    assert (end.exit_code, end.signal, end.oom_killed) == (2, None, False)


async def test_stream_starts_nothing_until_it_is_iterated(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    sandbox.commands.stream("echo hi")
    assert fake.requests_to("POST", "/commands") == []


async def test_a_stream_output_that_arrives_late_is_delivered_as_it_comes(akeln, fake):
    prints(fake, CmdResult(steps=[(0.01, "stdout", b"a\n"), (0.01, "stdout", b"b\n")]))
    sandbox = await akeln.sandboxes.create()
    events = await events_of(sandbox.commands.stream("whatever"))
    assert [e.data for e in events if e.type == "stdout"] == [b"a\n", b"b\n"]


async def test_a_new_event_type_passes_through_and_is_never_an_error(akeln, fake):
    fake.extra_events = [("usage", '{"cpu_ms": 7}'), ("notice", "plain text, not JSON")]
    sandbox = await akeln.sandboxes.create()
    events = await events_of(sandbox.commands.stream("echo hi"))
    assert [e.type for e in events] == ["started", "usage", "notice", "stdout", "exit"]
    assert events[1].raw == {"cpu_ms": 7}
    assert events[2].raw == "plain text, not JSON"
    assert (await sandbox.commands.run("echo hi")).stdout == "hi\n"


async def test_a_known_event_that_is_malformed_raises(akeln, fake):
    fake.extra_events = [("stdout", '{"data": "aGk=!"}')]
    sandbox = await akeln.sandboxes.create()
    with pytest.raises(KelnApiError, match="not base64"):
        await sandbox.commands.run("echo hi")


async def test_a_malformed_event_never_carries_the_key(akeln, fake):
    fake.extra_events = [("stdout", f"<html>a proxy echoed: Authorization: Bearer {fake.api_key}</html>")]
    sandbox = await akeln.sandboxes.create()
    with pytest.raises(KelnApiError, match="not a JSON object") as e:
        await sandbox.commands.run("echo hi")
    assert fake.api_key not in e.value.body and fake.api_key not in str(e.value)
    assert "Bearer [redacted]" in e.value.body


# -------------------------------------------------------------------------------------------------- starting sandbox


async def test_run_on_a_starting_sandbox_waits_past_stream_idle_timeout(options, fake):
    """The API answers a call to a starting sandbox only once it runs. That wait is no silence on a stream."""
    fake.start_mode, fake.starting_polls, fake.start_wait = "starting", 10**9, 0.4
    async with AsyncKeln(**options, stream_idle_timeout=0.1) as client:
        sandbox = await client.sandboxes.create(wait=False)
        assert sandbox.state == "starting"
        result = await sandbox.commands.run("echo hi")
    assert (result.stdout, result.exit_code) == ("hi\n", 0)
    assert len(fake.stream_requests()) == 1, "the stream was opened once and never given up on"


async def test_events_and_wait_on_a_starting_sandbox_wait_past_stream_idle_timeout(options, fake):
    async with AsyncKeln(**options, stream_idle_timeout=0.1) as client:
        sandbox = await client.sandboxes.create()
        command = await sandbox.commands.start("echo hi")
        fake.start_wait = 0.4
        fake.only_sandbox().state = "starting"  # as after a resume that answered 202
        assert [e.type for e in await events_of(command.events())] == ["started", "stdout", "exit"]
        fake.only_sandbox().state = "starting"
        assert (await command.wait()).stdout == "hi\n"
    assert len(fake.requests_to("GET", "/events")) == 2, "each stream was opened once and never given up on"


async def test_a_starting_sandbox_still_ends_a_wait_at_the_callers_timeout(options, fake):
    fake.start_mode, fake.starting_polls, fake.start_wait = "starting", 10**9, 5.0
    async with AsyncKeln(**options, stream_idle_timeout=0.1) as client:
        sandbox = await client.sandboxes.create(wait=False)
        with pytest.raises(KelnTimeoutError):
            await sandbox.commands.run("echo hi", timeout=0.3)
    assert len(fake.stream_requests()) == 1


# ---------------------------------------------------------------------------------------------------------- reattach


@pytest.mark.parametrize("mode", ["eof", "error", "cut"])
@pytest.mark.parametrize("after", [1, 2, 4, 7])
async def test_a_dropped_stream_reattaches_and_nothing_is_lost_or_repeated(akeln, fake, mode, after):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = mode, [after]
    sandbox = await akeln.sandboxes.create()
    events = await events_of(sandbox.commands.stream("whatever"))
    assert_each_line_once(events)
    first, second = fake.stream_requests()
    assert second["headers"]["last-event-id"] == str(after)
    assert second["path"].endswith(f"/commands/{events[0].command_id}/events")
    assert len(fake.only_sandbox().commands) == 1


async def test_a_quiet_stream_reattaches_past_stream_idle_timeout(options, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "silent", [3, 2]
    async with AsyncKeln(**options, stream_idle_timeout=0.05) as client:
        sandbox = await client.sandboxes.create()
        events = await events_of(sandbox.commands.stream("whatever"))
    assert_each_line_once(events)
    assert [r["headers"].get("last-event-id") for r in fake.stream_requests()] == [None, "3", "5"]


async def test_several_drops_in_a_row_still_lose_nothing(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "cut", [2, 1, 2, 1]
    sandbox = await akeln.sandboxes.create()
    assert_each_line_once(await events_of(sandbox.commands.stream("whatever")))
    assert len(fake.stream_requests()) == 5


async def test_run_survives_a_drop_with_its_whole_output(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "error", [3]
    sandbox = await akeln.sandboxes.create()
    seen = []
    result = await sandbox.commands.run("whatever", on_stdout=seen.append)
    assert result.stdout == SIX_LINES.decode()
    assert "".join(seen) == SIX_LINES.decode()
    assert result.id is not None


async def test_a_stream_lost_before_started_uses_the_command_id_header(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "error", [0]
    sandbox = await akeln.sandboxes.create()
    events = await events_of(sandbox.commands.stream("whatever"))
    assert_each_line_once(events)
    first, second = fake.stream_requests()
    assert (first["method"], second["method"]) == ("POST", "GET")
    assert "last-event-id" not in second["headers"]
    assert len(fake.only_sandbox().commands) == 1


async def test_with_no_header_the_started_event_names_the_command(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.send_command_id_header = False
    fake.drop_mode, fake.stream_drops = "error", [3]
    sandbox = await akeln.sandboxes.create()
    assert_each_line_once(await events_of(sandbox.commands.stream("whatever")))
    first, second = fake.stream_requests()
    assert (first["method"], second["method"]) == ("POST", "GET")
    assert second["headers"]["last-event-id"] == "3"


async def test_a_lost_start_with_no_header_is_sent_again_with_the_same_key_and_runs_once(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("POST", "/commands", status=None, after_handling=True, times=2)]
    assert_each_line_once(await events_of(sandbox.commands.stream("whatever")))
    sent = fake.requests_to("POST", "/commands")
    assert len(sent) == 3
    assert len({r["headers"]["idempotency-key"] for r in sent}) == 1
    assert len(fake.only_sandbox().commands) == 1


async def test_a_drop_before_any_event_with_no_header_replays_from_the_start(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.send_command_id_header = False
    fake.drop_mode, fake.stream_drops = "error", [0]
    sandbox = await akeln.sandboxes.create()
    assert_each_line_once(await events_of(sandbox.commands.stream("whatever")))
    assert [r["method"] for r in fake.stream_requests()] == ["POST", "POST"]
    assert len(fake.only_sandbox().commands) == 1


async def test_a_streamed_start_retries_429_503_and_key_in_use_honouring_retry_after(akeln, fake, sleeps):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("POST", "/commands", status=429, code="too_many_streams", retry_after=4),
                   Fault("POST", "/commands", status=503, code="temporarily_unavailable", retry_after=2),
                   Fault("POST", "/commands", status=409, code="idempotency_key_in_use")]
    result = await sandbox.commands.run("echo hi")
    assert result.stdout == "hi\n"
    assert sleeps[:2] == [4.0, 2.0]
    assert len({r["headers"]["idempotency-key"] for r in fake.requests_to("POST", "/commands")}) == 1
    assert len(fake.only_sandbox().commands) == 1


async def test_a_streamed_start_the_api_refuses_raises_at_once(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    with pytest.raises(KelnApiError) as e:
        await sandbox.commands.run("echo hi", cwd="/missing")
    assert (e.value.status, e.value.code, e.value.param) == (400, "invalid_parameter", "cwd")
    assert len(fake.requests_to("POST", "/commands")) == 1


async def test_a_reattach_honours_retry_after(akeln, fake, sleeps):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "eof", [2]
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("GET", "/events", status=429, code="too_many_streams", retry_after=11)]
    assert_each_line_once(await events_of(sandbox.commands.stream("whatever")))
    assert 11.0 in sleeps


async def test_a_refused_reattach_raises_with_the_command_named(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "eof", [2]
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("GET", "/events", status=409, code="sandbox_paused")]
    with pytest.raises(KelnApiError) as e:
        await events_of(sandbox.commands.stream("whatever"))
    assert e.value.code == "sandbox_paused"
    assert e.value.command_id in fake.only_sandbox().commands


async def test_reattaching_gives_up_after_max_reattach_attempts_in_a_row(options, fake, sleeps):
    prints(fake, CmdResult(hang=True))
    fake.pings = False
    fake.stream_drops = [1] + [0] * 50
    async with AsyncKeln(**options, max_reattach_attempts=3) as client:
        sandbox = await client.sandboxes.create()
        with pytest.raises(KelnConnectionError, match="may still be running") as e:
            await events_of(sandbox.commands.stream("whatever"))
    assert e.value.command_id in fake.only_sandbox().commands
    assert len(fake.stream_requests()) == 1 + 3
    assert sleeps == [0.5, 1.0, 2.0]


async def test_a_long_quiet_command_survives_any_number_of_drops(options, fake):
    prints(fake, CmdResult(steps=[(0.05, "stdout", b"at last\n")]))
    fake.stream_drops = [1] + [0] * 12  # each stream delivers one ping, then drops
    async with AsyncKeln(**options, max_reattach_attempts=2) as client:
        sandbox = await client.sandboxes.create()
        assert (await sandbox.commands.run("whatever")).stdout == "at last\n"
    assert len(fake.stream_requests()) == 14
    assert len(fake.only_sandbox().commands) == 1


async def test_a_stream_that_delivers_nothing_counts_even_after_output(options, fake):
    prints(fake, CmdResult(stdout=b"one\n", hang=True))
    fake.pings = False
    fake.stream_drops = [2] + [0] * 50
    async with AsyncKeln(**options, max_reattach_attempts=2) as client:
        sandbox = await client.sandboxes.create()
        with pytest.raises(KelnConnectionError) as e:
            await sandbox.commands.run("whatever")
    assert e.value.command_id in fake.only_sandbox().commands
    assert len(fake.stream_requests()) == 1 + 2


async def test_a_reattach_that_cannot_open_is_final_past_max_retries(options, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "eof", [2]
    async with AsyncKeln(**options, max_retries=1, max_reattach_attempts=50) as client:
        sandbox = await client.sandboxes.create()
        fake.faults = [Fault("GET", "/events", status=503, code="temporarily_unavailable", times=99)]
        with pytest.raises(KelnApiError) as e:
            await sandbox.commands.run("whatever")
    assert e.value.code == "temporarily_unavailable"
    assert e.value.command_id in fake.only_sandbox().commands
    assert len(fake.requests_to("GET", "/events")) == 2


async def test_delivered_events_reset_the_count_of_attempts(options, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.stream_drops = [2, 1, 1, 1, 1]
    async with AsyncKeln(**options, max_reattach_attempts=1) as client:
        sandbox = await client.sandboxes.create()
        assert_each_line_once(await events_of(sandbox.commands.stream("whatever")))


async def test_max_reattach_attempts_zero_raises_on_the_first_drop(options, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.stream_drops = [2]
    async with AsyncKeln(**options, max_reattach_attempts=0) as client:
        sandbox = await client.sandboxes.create()
        with pytest.raises(KelnConnectionError) as e:
            await events_of(sandbox.commands.stream("whatever"))
    assert e.value.command_id is not None


async def test_a_start_that_never_gets_an_answer_names_no_command(options, fake):
    async with AsyncKeln(**options, max_retries=2) as client:
        sandbox = await client.sandboxes.create()
        fake.faults = [Fault("POST", "/commands", status=None, times=99)]
        with pytest.raises(KelnConnectionError) as e:
            await sandbox.commands.run("echo hi")
    assert e.value.command_id is None
    assert len(fake.requests_to("POST", "/commands")) == 3


async def test_a_command_the_api_never_named_is_sent_again_with_the_same_key(options, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.send_command_id_header = False
    fake.pings = False
    fake.drop_mode, fake.stream_drops = "eof", [0, 0]
    async with AsyncKeln(**options, max_reattach_attempts=5) as client:
        sandbox = await client.sandboxes.create()
        assert_each_line_once(await events_of(sandbox.commands.stream("whatever")))
    sent = fake.requests_to("POST", "/commands")
    assert len(sent) == 3
    assert len({r["headers"]["idempotency-key"] for r in sent}) == 1
    assert len(fake.only_sandbox().commands) == 1


async def test_an_api_error_that_outlasts_the_retries_stays_an_api_error(options, fake):
    async with AsyncKeln(**options, max_retries=1) as client:
        sandbox = await client.sandboxes.create()
        fake.faults = [Fault("POST", "/commands", status=503, code="temporarily_unavailable", times=99)]
        with pytest.raises(KelnApiError) as e:
            await sandbox.commands.run("echo hi")
    assert e.value.code == "temporarily_unavailable"


@pytest.mark.parametrize(
    "status,code", [(502, "backend_error"), (503, "temporarily_unavailable"), (429, "rate_limited")]
)
async def test_an_error_event_always_raises_even_a_retryable_one(akeln, fake, status, code):
    sandbox = await akeln.sandboxes.create()
    fake.error_events = [(1, fake.error_body(status, code)["error"])]
    with pytest.raises(KelnApiError) as e:
        await sandbox.commands.run("echo hi")
    assert (e.value.status, e.value.code) == (None, code)
    assert len(fake.stream_requests()) == 1


async def test_an_error_event_raises_with_the_whole_error_and_never_reattaches(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    sandbox = await akeln.sandboxes.create()
    fake.error_events = [(2, fake.error_body(502, "backend_error", "The backend went away.", "x")["error"])]
    events = []
    with pytest.raises(KelnApiError) as e:
        async for event in sandbox.commands.stream("whatever"):
            events.append(event)
    error = e.value
    assert (error.status, error.code, error.type) == (None, "backend_error", "api_error")
    assert (error.message, error.param) == ("The backend went away.", "x")
    assert '"backend_error"' in error.body
    assert error.command_id in fake.only_sandbox().commands
    assert len(events) == 2
    assert len(fake.stream_requests()) == 1


async def test_an_event_the_stream_never_finished_is_not_delivered(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "cut", [3]
    sandbox = await akeln.sandboxes.create()
    assert_each_line_once(await events_of(sandbox.commands.stream("whatever")))


# -------------------------------------------------------------------------------------------------------- idempotency


async def test_each_command_start_sends_its_own_key_and_a_callers_key_wins(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.commands.run("echo a")
    await sandbox.commands.run("echo b")
    await sandbox.commands.run("echo c", idempotency_key="mine")
    await events_of(sandbox.commands.stream("echo d", idempotency_key="mine-2"))
    await sandbox.commands.start("echo e", idempotency_key="mine-3")
    keys = [r["headers"]["idempotency-key"] for r in fake.requests_to("POST", "/commands")]
    assert keys[0].startswith("keln-sdk-") and keys[1].startswith("keln-sdk-") and keys[0] != keys[1]
    assert keys[2:] == ["mine", "mine-2", "mine-3"]


async def test_the_same_key_never_runs_a_command_twice(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    first = await sandbox.commands.run("echo hi", idempotency_key="k")
    second = await sandbox.commands.run("echo hi", idempotency_key="k")
    assert (first.id, first.stdout) == (second.id, second.stdout)
    assert len(fake.only_sandbox().commands) == 1


async def test_the_same_key_with_another_body_is_refused(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.commands.run("echo hi", idempotency_key="k")
    with pytest.raises(KelnApiError) as e:
        await sandbox.commands.run("echo other", idempotency_key="k")
    assert e.value.code == "idempotency_key_reused"


# -------------------------------------------------------------------------------------------------------- background


async def test_start_answers_the_command_at_once(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start(
        "sleep 100", cwd="/tmp", env={"A": "1"}, user="root", timeout_s=9, stdin=True
    )
    assert (command.state, command.object, command.sandbox_id) == ("running", "command", sandbox.id)
    assert command.argv == ["bash", "-lc", "sleep 100"]
    assert command.stdin is True and command.exit_code is None
    assert fake.requests_to("POST", "/commands")[0]["json"] == {
        "command": "sleep 100", "cwd": "/tmp", "env": {"A": "1"}, "user": "root", "timeout_s": 9, "stdin": True,
        "background": True,
    }


async def test_a_lost_start_answer_retries_with_the_same_key_and_runs_once(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("POST", "/commands", status=None, after_handling=True)]
    command = await sandbox.commands.start("sleep 100")
    assert list(fake.only_sandbox().commands) == [command.id]
    keys = {r["headers"]["idempotency-key"] for r in fake.requests_to("POST", "/commands")}
    assert len(keys) == 1


async def test_wait_returns_the_whole_output_and_updates_the_command(akeln, fake):
    prints(fake, CmdResult(stdout=b"one\n", stderr=b"two\n", exit_code=4))
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("whatever")
    seen = []
    result = await command.wait(on_stdout=seen.append)
    assert (result.id, result.stdout, result.stderr, result.exit_code) == (command.id, "one\n", "two\n", 4)
    assert seen == ["one\n"]
    assert (command.state, command.exit_code) == ("exited", 4)


async def test_wait_survives_a_drop(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "error", [3]
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("whatever")
    assert (await command.wait()).stdout == SIX_LINES.decode()


async def test_events_replay_from_the_start_or_after_an_id(akeln, fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("whatever")
    assert_each_line_once(await events_of(command.events()))
    rest = await events_of(command.events(last_event_id="4"))
    assert [e.id for e in rest] == ["5", "6", "7", "8"]
    assert fake.requests_to("GET", "/events")[-1]["headers"]["last-event-id"] == "4"


async def test_refresh_and_get_read_the_command(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("sleep 100")
    fake.only_sandbox().commands[command.id].finish(0)
    assert await command.refresh() is command
    assert (command.state, command.exit_code) == ("exited", 0)
    found = await sandbox.commands.get(command.id)
    assert (found.id, found.state) == (command.id, "exited")


async def test_list_answers_every_command_newest_first(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    first = await sandbox.commands.start("sleep 1")
    second = await sandbox.commands.start("sleep 2")
    assert [c.id for c in await sandbox.commands.list()] == [second.id, first.id]


async def test_kill_ends_it_with_sigkill_and_the_field_is_exit_signal(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("sleep 100")
    assert await command.kill() is command
    assert (command.state, command.exit_signal) == ("exited", 9)
    assert (await command.wait()).exit_signal == 9
    await command.kill()


async def test_signal_sends_a_name_or_a_number(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("sleep 100")
    await command.signal("SIGUSR1")
    await command.signal(10)
    assert fake.only_sandbox().commands[command.id].signals == ["SIGUSR1", 10]
    await command.signal("TERM")
    assert (command.state, command.exit_signal) == ("exited", 15)


async def test_write_and_close_stdin(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("cat", stdin=True)
    await command.write(b"one\n")
    await command.write("twö\n")
    await command.close_stdin()
    await command.close_stdin()
    request = fake.requests_to("POST", "/stdin")[0]
    assert request["headers"]["content-type"] == "application/octet-stream"
    assert (await command.wait()).stdout == "one\ntwö\n"


async def test_writing_to_a_closed_stdin_raises(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("sleep 100")
    with pytest.raises(KelnApiError) as e:
        await command.write(b"x")
    assert e.value.code == "stdin_not_open"


async def test_stream_with_stdin_can_feed_a_running_command(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    stream = sandbox.commands.stream("cat", stdin=True)
    seen = []
    async for event in stream:
        if event.type == "started":
            command = await sandbox.commands.get(event.command_id)
            await command.write(b"hello\n")
            await command.close_stdin()
        seen.append(event)
    assert [e.data for e in seen if e.type == "stdout"] == [b"hello\n"]


# ----------------------------------------------------------------------------------------------------------- timeout


async def test_a_timeout_ends_the_wait_names_the_command_and_leaves_it_running(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    with pytest.raises(KelnTimeoutError) as e:
        await sandbox.commands.run("sleep 100", timeout=0.05)
    command = fake.only_sandbox().commands[e.value.command_id]
    assert command.exited is False and command.killed is False


async def test_a_timeout_ends_the_wait_on_a_command_that_never_stops_printing(akeln, fake):
    prints(fake, CmdResult(steps=[(0.005, "stdout", b"more\n")] * 2000))
    sandbox = await akeln.sandboxes.create()
    with pytest.raises(KelnTimeoutError) as e:
        await sandbox.commands.run("whatever", timeout=0.1)
    assert e.value.command_id in fake.only_sandbox().commands


async def test_every_stream_closes_after_a_drop_an_exit_and_a_callback_that_raises(fake):
    prints(fake, CmdResult(stdout=SIX_LINES))
    fake.drop_mode, fake.stream_drops = "error", [3]

    def boom(text):
        raise ValueError("mine")

    async with AsyncKeln(api_key=fake.api_key, base_url=fake.base_url, transport=fake.transport) as client:
        sandbox = await client.sandboxes.create()
        await sandbox.commands.run("whatever")
        assert (fake.opened_streams, fake.closed_streams) == (2, 2)
        with pytest.raises(ValueError, match="mine"):
            await sandbox.commands.run("whatever", on_stdout=boom)
        assert (fake.opened_streams, fake.closed_streams) == (3, 3)


async def test_a_timeout_ends_a_wait(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("sleep 100")
    with pytest.raises(KelnTimeoutError):
        await command.wait(timeout=0.05)


async def test_a_timeout_past_a_drop_shares_one_deadline(options, fake):
    prints(fake, CmdResult(hang=True))
    fake.drop_mode, fake.stream_drops = "eof", [1]
    async with AsyncKeln(**options) as client:
        sandbox = await client.sandboxes.create()
        with pytest.raises(KelnTimeoutError):
            await sandbox.commands.run("whatever", timeout=0.6)  # room for the 0.5 s wait before the reattach
    assert len(fake.stream_requests()) == 2


async def test_a_wait_the_timeout_cannot_cover_raises_the_failure_now(options, fake, sleeps):
    prints(fake, CmdResult(hang=True))
    fake.drop_mode, fake.stream_drops = "eof", [1]
    async with AsyncKeln(**options) as client:
        sandbox = await client.sandboxes.create()
        with pytest.raises(KelnConnectionError):
            await sandbox.commands.run("whatever", timeout=0.2)
    assert sleeps == []


async def test_timeout_is_not_sent_to_the_api(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.commands.run("echo hi", timeout=30)
    assert fake.requests_to("POST", "/commands")[0]["json"] == {"command": "echo hi"}
