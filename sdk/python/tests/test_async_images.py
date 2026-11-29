"""Images: saving a sandbox as one, finding and deleting them, and sandboxes started from them. scripts/unasync.py
turns this file into its sync twin."""

from __future__ import annotations

import httpx2
import pytest

from keln import (
    AsyncKeln,
    AsyncSandboxImage,
    ConflictError,
    KelnTimeoutError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
)

from fake_keln import FakeImage, FakeSandbox, Fault, new_id


def seed_images(fake, count, state="ready"):
    """Images of a sandbox that has gone, as if saved earlier."""
    sbx = FakeSandbox(id=new_id("sbx_"), body={})
    return [fake.add_image(sbx, state=state) for _ in range(count)]


# ------------------------------------------------------------------------------------------------------------ saving


async def test_a_snapshot_saves_the_sandbox_waits_until_the_image_is_ready_and_answers_it(akeln, fake, sleeps):
    sandbox = await akeln.sandboxes.create(cpu=2, memory_mb=4096)
    fake.only_sandbox().put("/home/user/app.py", b"print(1)\n")
    image = await sandbox.snapshot()
    (post,) = fake.requests_to("POST", "/snapshot")
    assert post["path"] == f"/v1/sandboxes/{sandbox.id}/snapshot"
    assert post["json"] == {}
    assert post["headers"]["idempotency-key"].startswith("keln-sdk-")
    stored = fake.only_image()
    assert isinstance(image, AsyncSandboxImage)
    assert (image.id, image.object, image.state, image.sandbox_id, image.template) == (
        stored.id, "image", "ready", sandbox.id, "base"
    )
    assert (image.cpu, image.memory_mb, image.disk_mb, image.metadata, image.error) == (2, 4096, 10240, {}, None)
    assert image.size_bytes == stored.size_bytes and image.size_bytes > 0
    assert (image.created_at, image.ready_at) == (stored.created_at, stored.ready_at)
    assert image.raw == stored.api()
    assert sleeps == [0.25]
    assert fake.only_sandbox().state == "running"


async def test_create_saves_by_the_sandbox_id_with_metadata_and_a_callers_key(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    image = await akeln.sandbox_images.create(sandbox.id, metadata={"team": "x"}, idempotency_key="mine")
    (post,) = fake.requests_to("POST", "/snapshot")
    assert post["path"] == f"/v1/sandboxes/{sandbox.id}/snapshot"
    assert post["json"] == {"metadata": {"team": "x"}}
    assert post["headers"]["idempotency-key"] == "mine"
    assert (image.state, image.sandbox_id, image.metadata) == ("ready", sandbox.id, {"team": "x"})


async def test_every_save_sends_its_own_key(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.snapshot()
    await akeln.sandbox_images.create(sandbox.id)
    keys = [r["headers"]["idempotency-key"] for r in fake.requests_to("POST", "/snapshot")]
    assert len(keys) == 2 and len(set(keys)) == 2


async def test_a_slow_save_is_polled_at_up_to_two_seconds_with_no_deadline(akeln, fake, sleeps):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 300
    assert (await sandbox.snapshot()).state == "ready"
    assert len(sleeps) == 301 and sleeps[:4] == [0.25, 0.5, 1.0, 2.0] and sleeps[-1] == 2.0


async def test_wait_false_returns_the_image_creating_at_once(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 1
    image = await sandbox.snapshot(wait=False)
    assert (image.state, image.size_bytes, image.ready_at, image.error) == ("creating", None, None, None)
    assert fake.requests_to("GET", image.id) == []
    assert (await image.refresh()).state == "creating"
    assert (await image.refresh()).state == "ready"


async def test_a_transient_failure_while_polling_is_retried(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("GET", "", status=503, code="temporarily_unavailable", times=2)]
    assert (await sandbox.snapshot()).state == "ready"


async def test_a_failed_image_is_a_result_with_its_error_not_an_exception(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls, fake.image_settles_as = 1, "failed"
    fake.image_error = {"code": "snapshot_failed", "message": "The image could not be saved. Try again."}
    image = await sandbox.snapshot()
    assert (image.state, image.error, image.size_bytes, image.ready_at) == ("failed", fake.image_error, None, None)
    assert fake.requests_to("DELETE") == []


async def test_a_new_state_and_a_new_error_code_pass_through_as_strings(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_settles_as = "replicating"
    assert (await sandbox.snapshot()).state == "replicating"
    other = await akeln.sandboxes.create()
    fake.image_settles_as, fake.image_error = "failed", {"code": "disk_unreadable", "message": "New."}
    assert (await other.snapshot()).error == {"code": "disk_unreadable", "message": "New."}


async def test_a_timeout_during_the_wait_deletes_the_image_it_saved(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 10**9
    # Long enough for the save request itself, short against a wait that never ends: the time must run out in the
    # wait. Run out during the save request, it leaves the image saved, as `create` documents.
    with pytest.raises(KelnTimeoutError):
        await sandbox.snapshot(timeout=0.5)
    assert fake.images == {}
    assert len(fake.requests_to("DELETE")) == 1


async def test_a_failed_poll_deletes_the_image_it_saved(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 5
    fake.faults = [Fault("GET", "", status=403, code="account_suspended", times=1)]
    with pytest.raises(PermissionDeniedError) as e:
        await sandbox.snapshot()
    assert e.value.code == "account_suspended"
    assert fake.images == {}


async def test_a_second_save_while_one_is_creating_raises_snapshot_in_progress_at_once(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 100
    await sandbox.snapshot(wait=False)
    with pytest.raises(ConflictError) as e:
        await sandbox.snapshot()
    assert (e.value.status, e.value.code) == (409, "snapshot_in_progress")
    assert len(fake.requests_to("POST", "/snapshot")) == 2


async def test_a_paused_sandbox_cannot_be_saved(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.pause()
    with pytest.raises(ConflictError) as e:
        await sandbox.snapshot()
    assert e.value.code == "sandbox_not_running"
    assert fake.images == {}


async def test_image_limit_raises_after_the_retries_any_429_gets(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_limit = 2
    fake.add_image(fake.only_sandbox())
    seed_images(fake, 1, state="creating")  # another sandbox's: one of this one's would be in progress
    fake.add_image(fake.only_sandbox(), state="failed")  # a failed image takes no room
    akeln._http._max_retries = 1
    with pytest.raises(RateLimitError) as e:
        await akeln.sandbox_images.create(sandbox.id)
    assert (e.value.status, e.value.code) == (429, "image_limit")
    assert len(fake.requests_to("POST", "/snapshot")) == 2


async def test_images_not_enabled_raises_as_the_api_answers_it(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("POST", "/snapshot", status=403, code="images_not_enabled", message="Images are off.")]
    with pytest.raises(PermissionDeniedError) as e:
        await sandbox.snapshot()
    assert (e.value.code, e.value.message) == ("images_not_enabled", "Images are off.")
    assert len(fake.requests_to("POST", "/snapshot")) == 1


async def test_saving_a_sandbox_that_does_not_exist_raises_sandbox_not_found(akeln, fake):
    with pytest.raises(NotFoundError) as e:
        await akeln.sandbox_images.create("sbx_missing")
    assert e.value.code == "sandbox_not_found"


# --------------------------------------------------------------------------------------------- retries and the key


async def test_a_save_retries_with_the_same_key_and_saves_one_image(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("POST", "/snapshot", status=503, code="temporarily_unavailable"),
                   Fault("POST", "/snapshot", status=409, code="idempotency_key_in_use")]
    await sandbox.snapshot()
    sent = fake.requests_to("POST", "/snapshot")
    assert len(sent) == 3
    assert len({r["headers"]["idempotency-key"] for r in sent}) == 1
    assert len(fake.images) == 1


async def test_a_lost_save_answer_retries_with_the_same_key_and_saves_one_image(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.faults = [Fault("POST", "/snapshot", status=None, after_handling=True)]
    image = await sandbox.snapshot()
    assert fake.only_image().id == image.id
    sent = fake.requests_to("POST", "/snapshot")
    assert len(sent) == 2
    assert sent[0]["headers"]["idempotency-key"] == sent[1]["headers"]["idempotency-key"]


async def test_a_key_used_again_with_another_body_raises_at_once(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.snapshot(idempotency_key="once", metadata={"n": "1"})
    with pytest.raises(ConflictError) as e:
        await sandbox.snapshot(idempotency_key="once", metadata={"n": "2"})
    assert e.value.code == "idempotency_key_reused"
    assert len(fake.requests_to("POST", "/snapshot")) == 2


# ---------------------------------------------------------------------------------------------------------- an image


async def test_refresh_updates_the_image_in_place_and_raw_keeps_a_field_the_sdk_does_not_name(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    image = await sandbox.snapshot()
    fake.only_image().metadata["changed"] = "yes"
    real_api = FakeImage.api

    def newer_api(self):
        return {**real_api(self), "region": "us-east-1"}

    FakeImage.api = newer_api
    try:
        assert await image.refresh() is image
    finally:
        FakeImage.api = real_api
    assert image.metadata == {"changed": "yes"}
    assert image.raw["region"] == "us-east-1"


async def test_wait_polls_a_creating_image_until_it_leaves_creating(akeln, fake, sleeps):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 2
    image = await sandbox.snapshot(wait=False)
    assert await image.wait() is image
    assert image.state == "ready"
    assert len(fake.requests_to("GET", image.id)) == 3
    assert sleeps == [0.25, 0.5, 1.0]
    await image.wait()
    assert len(fake.requests_to("GET", image.id)) == 3, "a settled image needs no request"


async def test_wait_returns_a_failed_image_as_it_is(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_settles_as, fake.image_error = "failed", {"code": "sandbox_stopped", "message": "It stopped."}
    image = await sandbox.snapshot(wait=False)
    assert (await image.wait()).error == {"code": "sandbox_stopped", "message": "It stopped."}


async def test_a_timeout_on_wait_leaves_the_image_alone(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.image_polls = 10**9
    image = await sandbox.snapshot(wait=False)
    with pytest.raises(KelnTimeoutError):
        await image.wait(timeout=0.02)
    assert fake.only_image().state == "creating"
    assert fake.requests_to("DELETE") == []


async def test_delete_deletes_the_image_and_after_that_it_is_image_not_found(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    image = await sandbox.snapshot()
    assert await image.delete() is image
    assert image.state == "deleted"
    assert fake.images == {}
    with pytest.raises(NotFoundError) as e:
        await image.delete()
    assert e.value.code == "image_not_found"
    with pytest.raises(NotFoundError):
        await image.refresh()


async def test_a_delete_retries(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    image = await sandbox.snapshot()
    fake.faults = [Fault("DELETE", image.id, status=502)]
    assert (await image.delete()).state == "deleted"
    assert len(fake.requests_to("DELETE", image.id)) == 2


async def test_a_retried_delete_that_lost_its_answer_raises_image_not_found_though_the_image_is_gone(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    image = await sandbox.snapshot()
    fake.faults = [Fault("DELETE", image.id, status=None, after_handling=True)]
    with pytest.raises(NotFoundError) as e:
        await image.delete()
    assert e.value.code == "image_not_found"
    assert fake.images == {}


# ------------------------------------------------------------------------------------------- get, list and delete


async def test_get_answers_an_image_and_raises_image_not_found(akeln, fake):
    (stored,) = seed_images(fake, 1)
    image = await akeln.sandbox_images.get(stored.id)
    assert isinstance(image, AsyncSandboxImage)
    assert (image.id, image.state, image.sandbox_id) == (stored.id, "ready", stored.sandbox_id)
    with pytest.raises(NotFoundError) as e:
        await akeln.sandbox_images.get("img_missing")
    assert e.value.code == "image_not_found"


async def test_list_iterates_every_page_newest_first(akeln, fake):
    images = seed_images(fake, 5)
    found = [i.id async for i in akeln.sandbox_images.list(limit=2)]
    assert found == [i.id for i in reversed(images)]
    pages = fake.requests_to("GET", "/v1/images")
    assert len(pages) == 3
    assert "after" not in pages[0]["params"]
    assert pages[1]["params"]["after"] == found[1]
    assert pages[2]["params"]["after"] == found[3]
    assert {r["params"]["limit"] for r in pages} == {"2"}


async def test_list_past_the_apis_default_page_of_twenty(akeln, fake):
    seed_images(fake, 45)
    assert len([i async for i in akeln.sandbox_images.list()]) == 45


async def test_list_reads_a_page_only_when_it_gets_there(akeln, fake):
    seed_images(fake, 5)
    async for _ in akeln.sandbox_images.list(limit=2):
        break
    assert len(fake.requests_to("GET", "/v1/images")) == 1


async def test_list_stops_at_a_page_with_no_cursor_whatever_has_more_says(akeln, fake):
    page = {"object": "list", "data": [{"id": "img_x", "state": "ready"}], "has_more": True, "next_cursor": None}
    fake.answer = lambda request: httpx2.Response(200, json=page)
    assert [i.id async for i in akeln.sandbox_images.list()] == ["img_x"]


async def test_list_shows_creating_ready_and_failed_by_default_and_filters_by_state(akeln, fake):
    (ready,) = seed_images(fake, 1)
    (creating,) = seed_images(fake, 1, state="creating")
    (failed,) = seed_images(fake, 1, state="failed")
    assert [i.id async for i in akeln.sandbox_images.list()] == [failed.id, creating.id, ready.id]
    assert "state" not in fake.requests[-1]["params"]
    assert [i.id async for i in akeln.sandbox_images.list(state="creating")] == [creating.id]
    assert [i.id async for i in akeln.sandbox_images.list(state=["ready", "failed"])] == [failed.id, ready.id]
    assert fake.requests[-1]["params"]["state"] == "ready,failed"


async def test_delete_by_id_answers_the_image_deleted(akeln, fake):
    (stored,) = seed_images(fake, 1)
    deleted = await akeln.sandbox_images.delete(stored.id)
    assert isinstance(deleted, AsyncSandboxImage)
    assert (deleted.id, deleted.state) == (stored.id, "deleted")
    assert fake.images == {}
    with pytest.raises(NotFoundError):
        await akeln.sandbox_images.delete(stored.id)


# ------------------------------------------------------------------------------------------ sandboxes from images


async def test_a_sandbox_from_an_image_starts_with_its_files_and_size_and_names_it(akeln, fake):
    sandbox = await akeln.sandboxes.create(cpu=2, memory_mb=4096)
    await sandbox.files.write("/home/user/app.py", "print(1)\n")
    image = await sandbox.snapshot()
    started = await akeln.sandboxes.create(image=image.id)
    assert fake.requests_to("POST", "/v1/sandboxes")[-1]["json"] == {"image": image.id}
    assert (started.image, started.template, started.cpu, started.memory_mb) == (image.id, "base", 2, 4096)
    assert started.raw["image"] == image.id
    assert await started.files.read_text("/home/user/app.py") == "print(1)\n"


async def test_cpu_and_memory_mb_go_over_the_images_size(akeln, fake):
    sandbox = await akeln.sandboxes.create(cpu=2, memory_mb=4096)
    image = await sandbox.snapshot()
    started = await akeln.sandboxes.create(image=image.id, cpu=4, memory_mb=8192)
    assert (started.image, started.cpu, started.memory_mb) == (image.id, 4, 8192)


async def test_an_image_not_ready_raises_image_not_ready_and_one_that_is_gone_image_not_found(akeln, fake):
    (creating,) = seed_images(fake, 1, state="creating")
    with pytest.raises(ConflictError) as e:
        await akeln.sandboxes.create(image=creating.id)
    assert (e.value.code, e.value.param) == ("image_not_ready", "image")
    with pytest.raises(NotFoundError) as e:
        await akeln.sandboxes.create(image="img_missing")
    assert (e.value.code, e.value.param) == ("image_not_found", "image")


async def test_a_sandbox_from_a_template_has_image_none_and_so_has_an_answer_without_the_field(options, fake):
    async with AsyncKeln(**options) as client:
        assert (await client.sandboxes.create()).image is None
        fake.answer = lambda request: httpx2.Response(200, json={"id": "sbx_x", "state": "running"})
        assert (await client.sandboxes.get("sbx_x")).image is None
