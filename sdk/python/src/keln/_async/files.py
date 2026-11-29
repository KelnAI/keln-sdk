"""A sandbox's files. Paths are absolute, and uploads and downloads stream with no limit."""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterable, Iterable
from typing import IO, Any, cast

from .._models import FileInfo
from .._shared import Deadline, sandbox_path
from .http import AsyncHttp, Timeout

Writable = bytes | bytearray | memoryview | str | IO[bytes] | Iterable[bytes] | AsyncIterable[bytes]

_CHUNK = 64 * 1024


async def _chunks(data: Writable, deadline: Deadline) -> AsyncGenerator[bytes, None]:
    """A stream's chunks as they are read, however long it runs: nothing here holds a file in memory."""
    if isinstance(data, AsyncIterable):  # async only
        async for chunk in data:  # async only
            deadline.check("write file")  # async only
            yield chunk  # async only
        return  # async only
    source = cast(Any, data)
    for chunk in iter(lambda: source.read(_CHUNK), b"") if hasattr(source, "read") else source:
        deadline.check("write file")
        yield chunk


class AsyncFiles:
    """`sandbox.files`."""

    def __init__(self, http: AsyncHttp, sandbox_id: str) -> None:
        self._http = http
        self._path = f"{sandbox_path(sandbox_id)}/files"

    async def read(self, path: str, *, timeout: Timeout = None) -> bytes:
        """A file's bytes."""
        return await self._http.fetch("read file", "GET", self._path, params={"path": path}, safe=True, timeout=timeout)

    async def read_text(self, path: str, *, timeout: Timeout = None) -> str:
        """A file's text, decoded as UTF-8."""
        return (await self.read(path, timeout=timeout)).decode("utf-8")

    def stream(self, path: str, *, timeout: Timeout = None) -> AsyncGenerator[bytes, None]:
        """Iterate a file's bytes in chunks, for a file too large to hold in memory."""
        return self._http.download("read file", self._path, params={"path": path}, timeout=timeout)

    async def write(self, path: str, data: Writable, *, timeout: Timeout = None) -> FileInfo:
        """Write a file, replacing one already there. `data` is bytes, text, a binary file, or an iterable of bytes."""
        deadline = self._http.deadline(timeout)
        if isinstance(data, str):
            content: bytes | AsyncGenerator[bytes, None] = data.encode()
        elif isinstance(data, bytes | bytearray | memoryview):
            content = bytes(data)
        else:
            content = _chunks(data, deadline)
        raw = await self._http.call(
            "write file",
            "PUT",
            self._path,
            params={"path": path},
            content=content,
            headers={"Content-Type": "application/octet-stream"},
            timeout=deadline,
        )
        return FileInfo.from_api(raw)

    async def stat(self, path: str, *, timeout: Timeout = None) -> FileInfo:
        """What is at `path`, following symbolic links."""
        raw = await self._http.call(
            "stat file", "GET", f"{self._path}/stat", params={"path": path}, safe=True, timeout=timeout
        )
        return FileInfo.from_api(raw)

    async def delete(self, path: str, *, timeout: Timeout = None) -> None:
        """Delete a file or a symbolic link. A directory is `409 is_a_directory`: remove it with a command."""
        await self._http.call("delete file", "DELETE", self._path, params={"path": path}, safe=True, timeout=timeout)

    async def mkdir(self, path: str, *, timeout: Timeout = None) -> FileInfo:
        """Make a directory and any missing parents."""
        raw = await self._http.call(
            "make directory", "POST", f"{self._path}/mkdir", json={"path": path}, timeout=timeout
        )
        return FileInfo.from_api(raw)

    async def move(self, src: str, dst: str, *, overwrite: bool = False, timeout: Timeout = None) -> FileInfo:
        """Move or rename a file or directory. `dst` is the new path itself, never a directory to move into."""
        body = {"from": src, "to": dst, "overwrite": overwrite}
        raw = await self._http.call("move path", "POST", f"{self._path}/move", json=body, timeout=timeout)
        return FileInfo.from_api(raw)

    async def list(self, path: str, *, timeout: Timeout = None) -> list[FileInfo]:
        """A directory's entries."""
        page = await self._http.call(
            "list files", "GET", f"{self._path}/list", params={"path": path}, safe=True, timeout=timeout
        )
        return [FileInfo.from_api(raw) for raw in page.get("data", [])]
