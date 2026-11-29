"""Files. scripts/unasync.py turns this file into its sync twin."""

from __future__ import annotations

import io

import pytest

from keln import KelnApiError, KelnConnectionError, KelnTimeoutError

from fake_keln import Fault

BLOB = bytes(range(256)) * 4


async def test_write_then_read_bytes_and_text(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    written = await sandbox.files.write("/tmp/blob.bin", BLOB)
    assert (written.path, written.size) == ("/tmp/blob.bin", len(BLOB))
    assert written.raw["object"] == "file"
    assert await sandbox.files.read("/tmp/blob.bin") == BLOB
    await sandbox.files.write("/tmp/note.txt", "héllo\n")
    assert await sandbox.files.read_text("/tmp/note.txt") == "héllo\n"
    assert fake.only_sandbox().files["/tmp/note.txt"] == "héllo\n".encode()


async def test_write_sends_raw_bytes_with_the_contracts_content_type(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.files.write("/tmp/x", b"data")
    request = fake.requests_to("PUT", "/files")[0]
    assert request["headers"]["content-type"] == "application/octet-stream"
    assert request["params"] == {"path": "/tmp/x"}
    assert request["content"] == b"data"


@pytest.mark.parametrize("as_", [bytearray, memoryview, io.BytesIO, lambda data: iter([data[:10], data[10:]])])
async def test_write_takes_a_stream(akeln, fake, as_):
    sandbox = await akeln.sandboxes.create()
    await sandbox.files.write("/tmp/x", as_(BLOB))
    assert fake.only_sandbox().files["/tmp/x"] == BLOB


async def test_write_streams_a_generator_with_no_limit_of_ours(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    pulled = []

    def chunks():
        for n in range(256):
            pulled.append(n)
            yield bytes([n]) * 64 * 1024

    written = await sandbox.files.write("/tmp/big", chunks())
    assert written.size == 16 * 1024 * 1024
    assert len(pulled) == 256


async def test_stream_iterates_a_file_in_chunks(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.only_sandbox().put("/tmp/big", BLOB * 1000)
    got = bytearray()
    async for chunk in sandbox.files.stream("/tmp/big"):
        got += chunk
    assert got == BLOB * 1000


async def test_read_has_no_size_limit_of_ours(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    big = bytes(range(256)) * 64 * 1024
    fake.only_sandbox().put("/tmp/big", big)
    assert await sandbox.files.read("/tmp/big") == big


async def test_a_read_retries(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.only_sandbox().put("/tmp/x", b"data")
    fake.faults = [Fault("GET", "/files", status=503, code="temporarily_unavailable"),
                   Fault("GET", "/files", status=None)]
    assert await sandbox.files.read("/tmp/x") == b"data"


async def test_a_stream_retries_until_its_first_chunk(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    fake.only_sandbox().put("/tmp/x", b"data")
    fake.faults = [Fault("GET", "/files", status=503, code="temporarily_unavailable", times=2)]
    assert [chunk async for chunk in sandbox.files.stream("/tmp/x")] == [b"data"]


async def test_a_missing_file_raises_with_its_param(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    for call in (sandbox.files.read, sandbox.files.stat, sandbox.files.delete):
        with pytest.raises(KelnApiError) as e:
            await call("/nope")
        assert (e.value.status, e.value.code, e.value.param) == (404, "file_not_found", "path")


async def test_stream_raises_a_missing_file_too(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    with pytest.raises(KelnApiError) as e:
        async for _ in sandbox.files.stream("/nope"):
            pass
    assert e.value.code == "file_not_found"


async def test_a_retried_delete_that_lost_its_answer_raises_404_though_the_file_is_gone(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.files.write("/tmp/x", b"data")
    fake.faults = [Fault("DELETE", "/files", status=None, after_handling=True)]
    with pytest.raises(KelnApiError) as e:
        await sandbox.files.delete("/tmp/x")
    assert e.value.code == "file_not_found"
    assert fake.only_sandbox().files == {}


async def test_stat_describes_a_path(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.files.write("/tmp/x", b"data")
    info = await sandbox.files.stat("/tmp/x")
    assert (info.path, info.type, info.size) == ("/tmp/x", "file", 4)
    assert (await sandbox.files.stat("/tmp")).type == "dir"


async def test_list_answers_a_directorys_entries(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.files.write("/tmp/a.txt", b"a")
    await sandbox.files.mkdir("/tmp/sub")
    entries = await sandbox.files.list("/tmp")
    assert [(e.name, e.path, e.type) for e in entries] == [("sub", "/tmp/sub", "dir"), ("a.txt", "/tmp/a.txt", "file")]
    assert entries[1].size == 1


async def test_delete_removes_a_file(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.files.write("/tmp/x", b"data")
    assert await sandbox.files.delete("/tmp/x") is None
    assert fake.only_sandbox().files == {}


async def test_mkdir_makes_the_directory_and_its_parents(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    info = await sandbox.files.mkdir("/tmp/a/b/c")
    assert (info.path, info.type) == ("/tmp/a/b/c", "dir")
    assert "/tmp/a/b" in fake.only_sandbox().dirs
    assert fake.requests_to("POST", "/mkdir")[0]["json"] == {"path": "/tmp/a/b/c"}


async def test_move_renames_and_refuses_to_replace_unless_told(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.files.write("/tmp/a", b"a")
    await sandbox.files.write("/tmp/b", b"b")
    with pytest.raises(KelnApiError) as e:
        await sandbox.files.move("/tmp/a", "/tmp/b")
    assert (e.value.code, e.value.param) == ("path_exists", "to")
    moved = await sandbox.files.move("/tmp/a", "/tmp/b", overwrite=True)
    assert (moved.path, moved.size) == ("/tmp/b", 1)
    assert fake.only_sandbox().files == {"/tmp/b": b"a"}
    assert fake.requests_to("POST", "/move")[-1]["json"] == {"from": "/tmp/a", "to": "/tmp/b", "overwrite": True}


async def test_a_file_call_to_a_stopped_sandbox_raises(akeln, fake):
    sandbox = await akeln.sandboxes.create()
    await sandbox.delete()
    with pytest.raises(KelnApiError) as e:
        await sandbox.files.read("/tmp/x")
    assert e.value.code == "sandbox_not_running"


async def test_a_local_read_failure_during_an_upload_stays_what_it_is(akeln, fake):
    sandbox = await akeln.sandboxes.create()

    def chunks():
        yield b"some"
        raise FileNotFoundError("the caller's own file went away")

    with pytest.raises(FileNotFoundError):
        await sandbox.files.write("/tmp/x", chunks())


async def test_a_timeout_stops_an_upload_between_chunks(akeln, fake):
    sandbox = await akeln.sandboxes.create()

    def forever():
        while True:
            yield b"x" * 1024

    with pytest.raises((KelnTimeoutError, KelnConnectionError)):
        await sandbox.files.write("/tmp/x", forever(), timeout=0.02)
