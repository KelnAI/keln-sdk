"""Sandboxes and templates. scripts/unasync.py turns this file into its sync twin."""

from __future__ import annotations

import httpx2
import pytest

from keln import AsyncKeln, KelnApiError, KelnError, KelnTimeoutError

from fake_keln import FakeSandbox, Fault, new_id


async def test_create_answers_a_running_sandbox_with_its_fields(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    assert (sandbox.state, sandbox.object, sandbox.template) == ("running", "sandbox", "base")
    assert (sandbox.cpu, sandbox.memory_mb, sandbox.disk_mb) == (1, 1024, 10240)
    assert sandbox.raw == fake.only_sandbox().api()
    assert sandbox.id.startswith("sbx_")
    assert sandbox.ended_at is None


async def test_create_takes_every_field_of_sandbox_create(akeln, fake):
    await akeln.sandboxes.create(
        template="base", cpu=2, memory_mb=4096, timeout_s=600, env={"A": "1"}, metadata={"team": "x"},
        network={"internet": False, "allow": ["pypi.org"]},
    )
    assert fake.requests_to("POST", "/v1/sandboxes")[0]["json"] == {
        "template": "base", "cpu": 2, "memory_mb": 4096, "timeout_s": 600, "env": {"A": "1"},
        "metadata": {"team": "x"}, "network": {"internet": False, "allow": ["pypi.org"]},
    }


async def test_create_sends_only_what_the_caller_set(akeln, fake):
    await akeln.sandboxes.create(timeout_s=60)
    assert fake.requests_to("POST", "/v1/sandboxes")[0]["json"] == {"timeout_s": 60}


async def test_a_create_that_answers_202_is_polled_until_it_leaves_starting(akeln, fake, sleeps):
    fake.start_mode, fake.starting_polls = "starting", 3
    sandbox = await akeln.sandboxes.create()
    assert sandbox.state == "running"
    assert len(fake.requests_to("GET", sandbox.id)) == 4
    assert sleeps == [0.25, 0.5, 1.0, 2.0]


async def test_polling_a_slow_start_settles_at_two_seconds_with_no_deadline(akeln, fake, sleeps):
    fake.start_mode, fake.starting_polls = "starting", 300
    sandbox = await akeln.sandboxes.create()
    assert sandbox.state == "running"
    assert len(sleeps) == 301 and sleeps[-1] == 2.0


async def test_wait_false_returns_a_starting_sandbox_at_once(akeln, fake):
    fake.start_mode = "starting"
    sandbox = await akeln.sandboxes.create(wait=False)
    assert sandbox.state == "starting"
    assert fake.requests_to("GET") == []


async def test_a_sandbox_that_fails_to_start_raises_sandbox_not_running(akeln, fake):
    fake.start_mode, fake.stop_while_starting = "starting", True
    with pytest.raises(KelnError) as e:
        await akeln.sandboxes.create()
    assert e.value.code == "sandbox_not_running"
    assert fake.only_sandbox().id in str(e.value) and "end_reason failed" in str(e.value)
    assert fake.requests_to("DELETE") == [], "a stopped sandbox has nothing to stop"


async def test_a_new_state_after_starting_is_not_a_failed_start(akeln, fake):
    fake.start_mode, fake.starts_as = "starting", "warming"
    assert (await akeln.sandboxes.create()).state == "warming"


async def test_a_transient_failure_while_polling_is_retried(akeln, fake):
    fake.start_mode, fake.starting_polls = "starting", 1
    fake.faults = [Fault("GET", "", status=503, code="temporarily_unavailable", times=2)]
    sandbox = await akeln.sandboxes.create()
    assert sandbox.state == "running"


async def test_a_timeout_during_the_wait_stops_the_sandbox_it_started(akeln, fake):
    fake.start_mode, fake.starting_polls = "starting", 10**9
    with pytest.raises(KelnTimeoutError):
        await akeln.sandboxes.create(timeout=0.02)
    assert fake.only_sandbox().state == "stopped"


async def test_a_create_whose_answer_was_lost_waits_out_its_key_in_use_past_max_retries(akeln, fake, sleeps):
    """A create repeated while the first still runs finds its key in use. The create waits it out and gets the sandbox
    the first request started."""
    fake.faults = [Fault("POST", "/v1/sandboxes", status=None, after_handling=True),
                   Fault("POST", "/v1/sandboxes", status=409, code="idempotency_key_in_use", times=12)]
    sandbox = await akeln.sandboxes.create()
    assert sandbox.id == fake.only_sandbox().id and sandbox.state == "running"
    creates = fake.requests_to("POST", "/v1/sandboxes")
    assert len(creates) == 14 and len({r["headers"]["idempotency-key"] for r in creates}) == 1
    assert sleeps == [0.5] + [0.5, 1.0, 2.0, 4.0] + [5.0] * 8, "the lost answer counts, the key in use does not"


async def test_a_key_in_use_waits_as_long_as_retry_after_says(akeln, fake, sleeps):
    fake.faults = [Fault("POST", "/v1/sandboxes", status=409, code="idempotency_key_in_use", retry_after=3, times=7)]
    sandbox = await akeln.sandboxes.create()
    assert sandbox.id == fake.only_sandbox().id
    assert sleeps == [3.0] * 7


async def test_the_callers_timeout_still_ends_the_wait_for_a_key_in_use(akeln, fake, sleeps):
    fake.faults = [Fault("POST", "/v1/sandboxes", status=409, code="idempotency_key_in_use", retry_after=5,
                         times=10**6)]
    with pytest.raises(KelnApiError) as e:
        await akeln.sandboxes.create(timeout=3)
    assert (e.value.status, e.value.code) == (409, "idempotency_key_in_use")
    assert sleeps == [], "a wait the timeout cannot cover raises at once"
    assert len(fake.requests_to("POST", "/v1/sandboxes")) == 1


async def test_a_failed_poll_stops_the_sandbox_it_started(akeln, fake):
    fake.start_mode = "starting"
    fake.faults = [Fault("GET", "", status=403, code="key_suspended", times=1)]
    with pytest.raises(KelnApiError) as e:
        await akeln.sandboxes.create()
    assert e.value.code == "key_suspended"
    assert fake.only_sandbox().state == "stopped"


async def test_get_answers_a_stopped_sandbox_too(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.delete()
    found = await akeln.sandboxes.get(sandbox.id)
    assert (found.id, found.state, found.end_reason) == (sandbox.id, "stopped", "deleted")


async def test_refresh_updates_the_object_in_place(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.only_sandbox().state = "paused"
    assert await sandbox.refresh() is sandbox
    assert sandbox.state == "paused"
    assert sandbox.raw["state"] == "paused"


async def test_update_sends_network_and_ports_whole(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.update(network={"internet": False})
    await sandbox.update(ports=[{"port": 3000, "public": True}])
    await sandbox.update(ports=[])
    await sandbox.update(network={"internet": True}, ports=[{"port": 8000}])
    assert [r["json"] for r in fake.requests_to("PATCH")] == [
        {"network": {"internet": False}}, {"ports": [{"port": 3000, "public": True}]}, {"ports": []},
        {"network": {"internet": True}, "ports": [{"port": 8000}]},
    ]
    assert sandbox.ports[0]["url"].startswith("https://8000-")
    assert sandbox.network == {"internet": True}


async def test_set_timeout_sets_a_new_expiry(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    before = sandbox.expires_at
    await sandbox.set_timeout(5000)
    assert fake.requests_to("POST", "/timeout")[0]["json"] == {"timeout_s": 5000}
    assert sandbox.expires_at > before


async def test_a_paused_sandbox_answers_409_until_it_is_resumed(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.pause()
    assert sandbox.state == "paused" and sandbox.paused_at is not None
    with pytest.raises(KelnApiError) as e:
        await sandbox.commands.run("echo hi")
    assert e.value.code == "sandbox_paused"
    await sandbox.resume(timeout_s=900)
    assert sandbox.state == "running" and sandbox.paused_at is None
    assert fake.requests_to("POST", "/resume")[0]["json"] == {"timeout_s": 900}
    assert (await sandbox.commands.run("echo back")).stdout == "back\n"


async def test_resume_sends_no_body_without_a_timeout(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.pause()
    await sandbox.resume()
    assert fake.requests_to("POST", "/resume")[0]["content"] == b""


async def test_a_resume_that_answers_202_is_polled_until_it_runs(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.pause()
    fake.resume_mode, fake.starting_polls = "starting", 2
    await sandbox.resume()
    assert sandbox.state == "running"
    assert len(fake.requests_to("GET", sandbox.id)) == 3


@pytest.mark.parametrize("ends", ["paused", "stopped"])
async def test_a_resume_that_ends_paused_or_stopped_raises_sandbox_not_running(akeln, fake, ends):
    sandbox = await akeln.sandboxes.create()
    await sandbox.pause()
    fake.resume_mode, fake.starts_as = "starting", ends
    with pytest.raises(KelnError) as e:
        await sandbox.resume()
    assert e.value.code == "sandbox_not_running"
    assert sandbox.state == ends
    assert fake.requests_to("DELETE") == [], "a failed resume leaves the sandbox as it is"


async def test_stopping_a_stopped_sandbox_is_a_no_op(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.delete()
    ended = sandbox.ended_at
    await sandbox.delete()
    assert (sandbox.state, sandbox.end_reason) == ("stopped", "deleted")
    assert sandbox.ended_at >= ended


async def test_leaving_the_block_stops_the_sandbox(akeln, fake):
    async with await akeln.sandboxes.create() as sandbox:
        assert sandbox.state == "running"
    assert sandbox.state == "stopped"


async def test_an_exception_in_the_block_still_stops_it_and_stays_the_exception(akeln, fake):
    with pytest.raises(ValueError, match="mine"):
        async with await akeln.sandboxes.create():
            raise ValueError("mine")
    assert fake.only_sandbox().state == "stopped"


def seed(fake, count):
    sandboxes = [FakeSandbox(id=new_id("sbx_"), body={"metadata": {"n": str(n), "all": "yes"}}) for n in range(count)]
    fake.sandboxes.update({s.id: s for s in sandboxes})
    return sandboxes


async def test_list_iterates_every_page_newest_first(akeln, fake):
    sandboxes = seed(fake, 5)
    found = [s.id async for s in akeln.sandboxes.list(limit=2)]
    assert found == [s.id for s in reversed(sandboxes)]
    pages = fake.requests_to("GET", "/v1/sandboxes")
    assert len(pages) == 3
    assert "after" not in pages[0]["params"]
    assert pages[1]["params"]["after"] == found[1]
    assert pages[2]["params"]["after"] == found[3]
    assert {r["params"]["limit"] for r in pages} == {"2"}


async def test_list_stops_at_a_page_with_no_cursor_whatever_has_more_says(akeln, fake):
    page = {"object": "list", "data": [{"id": "sbx_x", "state": "running"}], "has_more": True, "next_cursor": None}
    fake.answer = lambda request: httpx2.Response(200, json=page)
    assert [s.id async for s in akeln.sandboxes.list()] == ["sbx_x"]


async def test_list_past_the_apis_default_page_of_twenty(akeln, fake):
    seed(fake, 45)
    assert len([s async for s in akeln.sandboxes.list()]) == 45


async def test_list_reads_a_page_only_when_it_gets_there(akeln, fake):
    seed(fake, 5)
    async for _ in akeln.sandboxes.list(limit=2):
        break
    assert len(fake.requests_to("GET", "/v1/sandboxes")) == 1


async def test_list_returns_sandboxes_that_work(akeln, fake):
    seed(fake, 1)
    async for sandbox in akeln.sandboxes.list():
        assert (await sandbox.commands.run("echo hi")).stdout == "hi\n"
        await sandbox.delete()
    assert fake.only_sandbox().state == "stopped"


async def test_list_filters_by_metadata_and_state(akeln, fake):
    sandboxes = seed(fake, 3)
    sandboxes[0].state = "stopped"
    assert [s.id async for s in akeln.sandboxes.list(metadata={"n": "1", "all": "yes"})] == [sandboxes[1].id]
    assert [s.id async for s in akeln.sandboxes.list(state="stopped")] == [sandboxes[0].id]
    both = [s.id async for s in akeln.sandboxes.list(state=["stopped", "running"])]
    assert len(both) == 3
    assert fake.requests[-1]["params"]["state"] == "stopped,running"
    assert fake.requests[0]["params"]["metadata[n]"] == "1"


async def test_templates_list(akeln, fake):
    (template,) = await akeln.templates.list()
    assert (template.name, template.cpu, template.memory_mb, template.disk_mb) == ("base", 1, 1024, 10240)
    assert template.raw["object"] == "sandbox_template"


async def test_a_new_state_passes_through_as_a_string_and_a_new_field_through_raw(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    real_api = FakeSandbox.api

    def newer_api(self):
        return {**real_api(self), "state": "hibernating", "end_reason": "new_reason", "new_field": {"x": 1}}

    FakeSandbox.api = newer_api
    try:
        await sandbox.refresh()
    finally:
        FakeSandbox.api = real_api
    assert (sandbox.state, sandbox.end_reason) == ("hibernating", "new_reason")
    assert sandbox.raw["new_field"] == {"x": 1}


async def test_a_field_the_api_leaves_out_is_none(options, fake):
    fake.answer = lambda request: httpx2.Response(201, json={"id": "sbx_x", "state": "running"})
    async with AsyncKeln(**options) as client:
        sandbox = await client.sandboxes.create()
    assert (sandbox.id, sandbox.state, sandbox.template, sandbox.ports) == ("sbx_x", "running", None, None)
