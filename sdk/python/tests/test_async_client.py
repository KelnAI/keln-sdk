"""The client, retries, errors and the key. scripts/unasync.py turns this file into its sync twin."""

from __future__ import annotations

import logging

import httpx2
import pytest

from keln import AsyncKeln, KelnApiError, KelnConnectionError, KelnError, KelnTimeoutError, __version__

from fake_keln import DripStream, Fault


async def test_no_key_is_an_error_at_construction(monkeypatch):
    monkeypatch.delenv("KELN_API_KEY", raising=False)
    with pytest.raises(KelnError, match="KELN_API_KEY"):
        AsyncKeln()


async def test_key_and_url_come_from_the_environment(monkeypatch, fake):
    monkeypatch.setenv("KELN_API_KEY", fake.api_key)
    monkeypatch.setenv("KELN_SANDBOX_URL", "https://env.example/")
    async with AsyncKeln(transport=fake.transport) as client:
        assert repr(client) == "AsyncKeln(base_url='https://env.example')"
        await client.sandboxes.create()
    assert fake.requests[0]["headers"]["host"] == "env.example"


async def test_arguments_win_over_the_environment_and_the_default_url(monkeypatch, fake):
    monkeypatch.setenv("KELN_API_KEY", "from-the-environment")
    monkeypatch.delenv("KELN_SANDBOX_URL", raising=False)
    async with AsyncKeln(api_key=fake.api_key, transport=fake.transport) as client:
        assert repr(client) == "AsyncKeln(base_url='https://sandbox.keln.ai')"
        await client.templates.list()
    assert fake.requests[0]["headers"]["authorization"] == f"Bearer {fake.api_key}"
    assert fake.requests[0]["headers"]["host"] == "sandbox.keln.ai"


async def test_every_request_carries_the_key_and_the_user_agent(akeln, fake):
    await akeln.templates.list()
    assert fake.requests[0]["headers"]["user-agent"] == f"keln-sdk-python/{__version__}"
    assert fake.requests[0]["headers"]["authorization"] == f"Bearer {fake.api_key}"


# ----------------------------------------------------------------------------------------------------------- retries


@pytest.mark.parametrize(
    "status,code", [(429, "rate_limited"), (502, "backend_error"), (503, "temporarily_unavailable")]
)
async def test_a_read_retries_429_502_and_503(akeln, fake, sleeps, status, code):
    fake.faults = [Fault("GET", "/sandbox-templates", status=status, code=code, times=2)]
    assert [t.name for t in await akeln.templates.list()] == ["base"]
    assert len(fake.requests_to("GET", "/sandbox-templates")) == 3
    assert sleeps == [0.5, 1.0]


async def test_a_read_retries_a_transport_failure(akeln, fake):
    fake.faults = [Fault("GET", "/sandbox-templates", status=None, times=2)]
    assert [t.name for t in await akeln.templates.list()] == ["base"]


async def test_retry_after_is_honoured_with_no_cap(akeln, fake, sleeps):
    fake.faults = [Fault("GET", "/sandbox-templates", status=429, code="rate_limited", retry_after=7),
                   Fault("GET", "/sandbox-templates", status=503, code="capacity_unavailable", retry_after=3600)]
    await akeln.templates.list()
    assert sleeps == [7.0, 3600.0]


async def test_backoff_doubles_up_to_five_seconds(akeln, fake, sleeps):
    fake.faults = [Fault("GET", "/sandbox-templates", status=503, code="temporarily_unavailable", times=5)]
    await akeln.templates.list()
    assert sleeps == [0.5, 1.0, 2.0, 4.0, 5.0]


async def test_retries_stop_at_max_retries(options, fake, sleeps):
    fake.faults = [Fault("GET", "/sandbox-templates", status=503, code="temporarily_unavailable", times=99)]
    async with AsyncKeln(**options, max_retries=2) as client:
        with pytest.raises(KelnApiError) as e:
            await client.templates.list()
    assert e.value.code == "temporarily_unavailable"
    assert len(fake.requests) == 3


async def test_max_retries_defaults_to_five(akeln, fake):
    fake.faults = [Fault("GET", "/sandbox-templates", status=503, code="temporarily_unavailable", times=99)]
    with pytest.raises(KelnApiError):
        await akeln.templates.list()
    assert len(fake.requests) == 1 + 5


async def test_max_retries_zero_never_retries(options, fake):
    fake.faults = [Fault("GET", "/sandbox-templates", status=None)]
    async with AsyncKeln(**options, max_retries=0) as client:
        with pytest.raises(KelnConnectionError):
            await client.templates.list()
    assert len(fake.requests) == 1


async def test_a_delete_retries(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("DELETE", sandbox.id, status=502)]
    await sandbox.delete()
    assert sandbox.state == "stopped"
    assert len(fake.requests_to("DELETE", sandbox.id)) == 2


async def test_a_lost_delete_answer_retries_and_the_second_stop_is_a_no_op(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("DELETE", sandbox.id, status=None, after_handling=True)]
    await sandbox.delete()
    assert sandbox.state == "stopped"


@pytest.mark.parametrize("status,code", [(429, "rate_limited"), (502, "backend_error"), (503, "pause_failed")])
async def test_a_post_with_no_idempotency_key_raises_at_once(akeln, fake, status, code):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("POST", "/pause", status=status, code=code, times=5)]
    with pytest.raises(KelnApiError) as e:
        await sandbox.pause()
    assert e.value.status == status
    assert len(fake.requests_to("POST", "/pause")) == 1


async def test_a_lost_answer_to_a_post_with_no_idempotency_key_raises_at_once(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("POST", "/pause", status=None, times=5)]
    with pytest.raises(KelnConnectionError):
        await sandbox.pause()
    assert len(fake.requests_to("POST", "/pause")) == 1


async def test_a_patch_and_a_file_write_raise_at_once(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("PATCH", sandbox.id, status=503, times=5), Fault("PUT", "/files", status=503, times=5)]
    with pytest.raises(KelnApiError):
        await sandbox.update(network={"internet": False})
    with pytest.raises(KelnApiError):
        await sandbox.files.write("/tmp/x", b"x")
    assert len(fake.requests_to("PATCH")) == 1
    assert len(fake.requests_to("PUT")) == 1


async def test_an_error_that_is_not_retryable_raises_at_once_on_a_read(akeln, fake):
    with pytest.raises(KelnApiError) as e:
        await akeln.sandboxes.get("sbx_missing")
    assert (e.value.status, e.value.code) == (404, "sandbox_not_found")
    assert len(fake.requests) == 1


async def test_a_bad_url_fails_at_once(fake, sleeps):
    async with AsyncKeln(api_key=fake.api_key, base_url="nonsense://nowhere") as client:
        with pytest.raises(KelnConnectionError):
            await client.templates.list()
    assert sleeps == []


# ------------------------------------------------------------------------------------------------------ idempotency


async def test_a_lost_create_answer_retries_with_the_same_key_and_starts_one_sandbox(akeln, fake):
    fake.faults = [Fault("POST", "/v1/sandboxes", status=None, after_handling=True)]
    sandbox = await akeln.sandboxes.create()
    assert fake.only_sandbox().id == sandbox.id
    sent = fake.requests_to("POST", "/v1/sandboxes")
    assert len(sent) == 2
    assert sent[0]["headers"]["idempotency-key"] == sent[1]["headers"]["idempotency-key"]
    assert sent[0]["headers"]["idempotency-key"].startswith("keln-sdk-")


async def test_idempotency_key_in_use_retries_until_the_first_attempt_answers(akeln, fake):
    fake.faults = [Fault("POST", "/v1/sandboxes", status=None, after_handling=True),
                   Fault("POST", "/v1/sandboxes", status=409, code="idempotency_key_in_use", times=3)]
    sandbox = await akeln.sandboxes.create()
    assert fake.only_sandbox().id == sandbox.id
    sent = fake.requests_to("POST", "/v1/sandboxes")
    assert len(sent) == 5
    assert len({r["headers"]["idempotency-key"] for r in sent}) == 1


async def test_a_retry_that_cannot_help_raises_the_first_refusal(akeln, fake):
    fake.faults = [Fault("POST", "/v1/sandboxes", status=409, code="idempotency_key_reused")]
    with pytest.raises(KelnApiError) as e:
        await akeln.sandboxes.create()
    assert e.value.code == "idempotency_key_reused"
    assert len(fake.requests) == 1


async def test_a_callers_own_key_wins_and_each_call_makes_its_own(akeln, fake):
    await akeln.sandboxes.create(idempotency_key="mine")
    await akeln.sandboxes.create()
    await akeln.sandboxes.create()
    keys = [r["headers"]["idempotency-key"] for r in fake.requests_to("POST", "/v1/sandboxes")]
    assert keys[0] == "mine"
    assert len(set(keys)) == 3


# ------------------------------------------------------------------------------------------------------------ errors


async def test_an_error_keeps_the_whole_body(akeln, fake):
    fake.faults = [Fault("GET", "/sandbox-templates", status=429, code="daily_limit", message="Used up.", param="cpu",
                         retry_after=9, times=99)]
    akeln._http._max_retries = 0
    with pytest.raises(KelnApiError) as e:
        await akeln.templates.list()
    error = e.value
    assert (error.status, error.code, error.type) == (429, "daily_limit", "rate_limit_error")
    assert (error.param, error.message, error.retry_after) == ("cpu", "Used up.", 9)
    assert '"code": "daily_limit"' in error.body or '"code":"daily_limit"' in error.body
    assert "Used up." in str(error)


async def test_an_error_that_is_not_json_keeps_its_body(akeln, fake):
    akeln._http._max_retries = 0

    fake.answer = lambda request: httpx2.Response(502, text="<html>bad gateway</html>")
    with pytest.raises(KelnApiError) as e:
        await akeln.templates.list()
    assert (e.value.status, e.value.code) == (502, None)
    assert e.value.body == "<html>bad gateway</html>"
    assert e.value.message == "<html>bad gateway</html>"


async def test_a_redirect_is_an_error(akeln, fake):
    fake.answer = lambda request: httpx2.Response(302, headers={"location": "https://elsewhere.example/"})
    with pytest.raises(KelnApiError) as e:
        await akeln.templates.list()
    assert e.value.status == 302


async def test_a_success_that_is_not_json_raises(akeln, fake):
    fake.answer = lambda request: httpx2.Response(200, text="not json")
    with pytest.raises(KelnApiError, match="not a JSON object"):
        await akeln.templates.list()


async def test_code_is_on_the_base_class(fake):
    assert KelnError("x").code is None
    assert KelnError("x", code="sandbox_not_running").code == "sandbox_not_running"


async def test_every_error_descends_from_keln_error(options, fake):
    assert issubclass(KelnApiError, KelnError) and issubclass(KelnConnectionError, KelnError)
    assert issubclass(KelnTimeoutError, KelnError)
    fake.faults = [Fault("GET", "/sandbox-templates", status=None, times=99)]
    async with AsyncKeln(**options, max_retries=1) as client:
        with pytest.raises(KelnError):
            await client.templates.list()


# --------------------------------------------------------------------------------------------------------------- key


async def test_the_key_is_stripped_and_a_key_a_header_cannot_carry_is_refused_without_quoting_it(fake):
    async with AsyncKeln(api_key=f" {fake.api_key}\n", transport=fake.transport) as client:
        await client.templates.list()
    assert fake.requests[0]["headers"]["authorization"] == f"Bearer {fake.api_key}"
    for bad in ("sk-sec\nret", "sk-sécret"):
        with pytest.raises(KelnError) as e:
            AsyncKeln(api_key=bad)
        assert "sec" not in str(e.value)


async def test_the_key_is_absent_from_every_repr(akeln, fake):
    key = fake.api_key
    sandbox = await akeln.sandboxes.create()
    command = await sandbox.commands.start("sleep")
    terminal = await sandbox.terminals.create("sleep")
    socket = await terminal.attach()
    result = await sandbox.commands.run("echo hi")
    for thing in (akeln, sandbox, command, terminal, socket, result, sandbox.commands, sandbox.files):
        assert key not in repr(thing)
    await socket.close()


async def test_a_sandboxs_port_token_stays_out_of_its_repr(akeln):
    sandbox = await akeln.sandboxes.create()
    await sandbox.update(ports=[{"port": 3000}])
    assert sandbox.port_token and sandbox.port_token not in repr(sandbox)


async def test_the_key_is_absent_from_error_text_even_when_a_server_echoes_it(akeln, fake):
    akeln._http._max_retries = 0

    def echoes(request):
        echoed = f"your header was {request.headers['authorization']}"
        return httpx2.Response(502, json={"error": {"type": "api_error", "code": "backend_error", "message": echoed}})

    fake.answer = echoes
    with pytest.raises(KelnApiError) as e:
        await akeln.templates.list()
    for text in (str(e.value), repr(e.value), e.value.body, e.value.message):
        assert fake.api_key not in text
    assert "[redacted]" in e.value.body


async def test_the_key_is_absent_from_a_garbled_success_too(akeln, fake):
    fake.answer = lambda request: httpx2.Response(200, text=f"echo {request.headers['authorization']}")
    with pytest.raises(KelnApiError) as e:
        await akeln.templates.list()
    assert fake.api_key not in e.value.body and "[redacted]" in e.value.body


async def test_the_key_is_absent_from_a_stream_error_event(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.error_events = [(1, fake.error_body(502, "backend_error", f"key {fake.api_key}")["error"])]
    with pytest.raises(KelnApiError) as e:
        await sandbox.commands.run("echo hi")
    assert fake.api_key not in str(e.value) and fake.api_key not in e.value.body


async def test_the_key_is_absent_from_a_connection_error(options, fake):
    fake.faults = [Fault("GET", "/sandbox-templates", status=None, times=99)]
    async with AsyncKeln(**options, max_retries=0) as client:
        with pytest.raises(KelnConnectionError) as e:
            await client.templates.list()
    assert fake.api_key not in str(e.value) and fake.api_key not in repr(e.value)
    assert fake.api_key not in str(e.value.__cause__)


async def test_the_key_is_absent_from_debug_logs(akeln, fake, caplog):
    for name in (None, "keln", "keln.websocket", "websockets", "websockets.client", "httpx2", "httpcore2"):
        caplog.set_level(logging.DEBUG, logger=name)
    sandbox = await akeln.sandboxes.create()
    await sandbox.commands.run("echo hi")
    terminal = await sandbox.terminals.create("echo hi")
    socket = await terminal.attach()
    async for _ in socket:
        pass
    await socket.close()
    assert fake.ws_attaches[0]["headers"]["Authorization"] == f"Bearer {fake.api_key}", "the socket did carry the key"
    client_side = [r for r in caplog.records if not r.name.startswith("websockets.server")]  # that is the fake's
    assert client_side, "logging was on"
    assert not [r for r in client_side if fake.api_key in r.getMessage()]


# ----------------------------------------------------------------------------------------------------------- timeout


async def test_a_timeout_raises_keln_timeout_error(akeln, fake):
    fake.faults = [Fault("GET", "/sandbox-templates", status=None, hold=30.0)]
    with pytest.raises(KelnTimeoutError):
        await akeln.templates.list(timeout=0.02)


async def test_the_clients_timeout_is_the_default_for_every_call(options, fake):
    fake.faults = [Fault("GET", "/sandbox-templates", status=None, hold=30.0)]
    async with AsyncKeln(**options, timeout=0.02) as client:
        with pytest.raises(KelnTimeoutError):
            await client.templates.list()


async def test_a_timeout_ends_a_body_that_never_stops_coming(akeln, fake):
    fake.answer = lambda request: httpx2.Response(200, stream=DripStream(fake))
    with pytest.raises(KelnTimeoutError):
        await akeln.templates.list(timeout=0.05)


async def test_no_timeout_means_no_deadline_of_ours(akeln, fake):
    assert akeln._http.deadline(None).left() is None
    timeout = akeln._http.deadline(None).httpx(None)
    assert (timeout.connect, timeout.read, timeout.write, timeout.pool) == (None, None, None, None)


async def test_a_retry_after_past_the_timeout_raises_the_api_error_now(akeln, fake, sleeps):
    fake.faults = [Fault("GET", "/sandbox-templates", status=429, code="rate_limited", retry_after=60, times=9)]
    with pytest.raises(KelnApiError) as e:
        await akeln.templates.list(timeout=5)
    assert e.value.retry_after == 60
    assert sleeps == []
