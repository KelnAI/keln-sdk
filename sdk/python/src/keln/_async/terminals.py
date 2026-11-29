"""Terminals: a program on a pseudo-terminal, and the socket that carries its input and output."""

from __future__ import annotations

import asyncio  # async only
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote

from websockets.asyncio.client import ClientConnection
from websockets.exceptions import ConnectionClosed, ConnectionClosedOK

from .._errors import KelnConnectionError, KelnError, KelnTimeoutError
from .._models import ApiObject
from .._shared import drop_none, sandbox_path
from .http import AsyncHttp, Timeout

# The first byte of every frame (the terminal protocol).
_INPUT, _RESIZE = b"\x00", b"\x01"
_OUTPUT, _EXIT = 0x00, 0x03
# The deadline for asking the API why a socket closed.
_LOOK_TIMEOUT_S = 5.0


class AsyncTerminalSocket:
    """A terminal's socket. Iterating it yields output bytes until the program ends, and `exit_code` then holds its
    code. A socket that drops while the program runs raises `KelnConnectionError`: attach again to read the output
    written from then on.
    """

    def __init__(self, ws: ClientConnection, terminal: AsyncTerminal) -> None:
        self._ws = ws
        self._terminal = terminal
        self._ended = False
        self.exit_code: int | None = None

    async def __aenter__(self) -> AsyncTerminalSocket:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.close()

    def __aiter__(self) -> AsyncTerminalSocket:
        return self

    async def __anext__(self) -> bytes:
        output = await self.recv()
        if output is None:
            raise StopAsyncIteration
        return output

    async def send(self, data: bytes | str) -> None:
        """Type into the terminal."""
        await self._send(_INPUT + (data.encode() if isinstance(data, str) else bytes(data)))

    async def resize(self, cols: int, rows: int) -> None:
        await self._send(_RESIZE + cols.to_bytes(2, "big") + rows.to_bytes(2, "big"))

    async def _send(self, frame: bytes) -> None:
        try:
            await self._ws.send(frame)
        except ConnectionClosed as e:
            raise KelnConnectionError(f"The terminal socket is closed: {e}") from e

    async def recv(self, *, timeout: float | None = None) -> bytes | None:
        """The next output, or None once the terminal has ended. `timeout` raises `KelnTimeoutError` and leaves the
        socket open."""
        while not self._ended:
            try:
                frame = await asyncio.wait_for(self._ws.recv(), timeout)
            except TimeoutError as e:
                raise KelnTimeoutError("No terminal output arrived within the timeout") from e
            except ConnectionClosedOK as e:
                self._end(e.rcvd.reason if e.rcvd is not None else "")
                break
            except ConnectionClosed as e:
                await self._broke(e)
                break
            if isinstance(frame, str) or not frame:
                continue  # text frames are not part of the protocol
            if frame[0] == _OUTPUT:
                return bytes(frame[1:])
            if frame[0] == _EXIT and len(frame) >= 5:
                self.exit_code = int.from_bytes(frame[1:5], "big", signed=True)
                self._ended = True
        return None

    def _end(self, reason: str) -> None:
        """A socket that closed without an exit frame can still carry the code, in the reason `exit:<code>`."""
        self._ended = True
        if self.exit_code is None and reason.startswith("exit:"):
            try:
                self.exit_code = int(reason.removeprefix("exit:"))
            except ValueError:
                pass

    async def _broke(self, error: ConnectionClosed) -> None:
        """A socket that closed uncleanly: the program ended that way, or only the connection dropped. The API knows."""
        try:
            await self._terminal.refresh(timeout=_LOOK_TIMEOUT_S)
        except KelnError:
            pass
        if self._terminal.state == "running":
            raise KelnConnectionError(f"The terminal connection was lost: {error}") from error
        self._ended, self.exit_code = True, self._terminal.exit_code

    async def close(self) -> None:
        await self._ws.close()


@dataclass
class AsyncTerminal(ApiObject):
    """A terminal. Its API fields are attributes, and `raw` holds the object as the API sent it."""

    id: str
    object: str
    sandbox_id: str
    state: str
    cols: int
    rows: int
    exit_code: int | None
    created_at: int
    ended_at: int | None
    _http: AsyncHttp = field(init=False, repr=False, compare=False)

    @classmethod
    def _new(cls, http: AsyncHttp, raw: dict[str, Any]) -> AsyncTerminal:
        terminal = cls.from_api(raw)
        terminal._http = http
        return terminal

    @property
    def _path(self) -> str:
        return f"{sandbox_path(self.sandbox_id)}/terminals/{quote(self.id, safe='')}"

    async def refresh(self, *, timeout: Timeout = None) -> AsyncTerminal:
        """Update this object in place."""
        return self._load(await self._http.call("get terminal", "GET", self._path, safe=True, timeout=timeout))

    async def attach(self, *, timeout: Timeout = None) -> AsyncTerminalSocket:
        """Open the terminal's socket. `timeout` bounds the opening, not the socket's life."""
        return AsyncTerminalSocket(await self._http.attach(f"{self._path}/ws", timeout=timeout), self)

    async def resize(self, cols: int, rows: int, *, timeout: Timeout = None) -> AsyncTerminal:
        raw = await self._http.call(
            "resize terminal", "POST", f"{self._path}/resize", json={"cols": cols, "rows": rows}, timeout=timeout
        )
        return self._load(raw)

    async def kill(self, *, timeout: Timeout = None) -> AsyncTerminal:
        """End the terminal's program. Ending an exited terminal changes nothing."""
        return self._load(await self._http.call("end terminal", "DELETE", self._path, safe=True, timeout=timeout))


class AsyncTerminals:
    """`sandbox.terminals`."""

    def __init__(self, http: AsyncHttp, sandbox_id: str) -> None:
        self._http = http
        self._path = f"{sandbox_path(sandbox_id)}/terminals"

    async def create(
        self,
        cmd: str | Sequence[str] | None = None,
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        cols: int | None = None,
        rows: int | None = None,
        timeout: Timeout = None,
    ) -> AsyncTerminal:
        """Start a program on a pseudo-terminal: `cmd` as a shell line or a program and its arguments, else a login
        shell."""
        body: dict[str, Any] = drop_none(cwd=cwd, env=env, cols=cols, rows=rows)
        if cmd is not None:
            body.update({"command": cmd} if isinstance(cmd, str) else {"argv": list(cmd)})
        raw = await self._http.call("start terminal", "POST", self._path, json=body, timeout=timeout)
        return AsyncTerminal._new(self._http, raw)

    async def get(self, terminal_id: str, *, timeout: Timeout = None) -> AsyncTerminal:
        path = f"{self._path}/{quote(terminal_id, safe='')}"
        return AsyncTerminal._new(
            self._http, await self._http.call("get terminal", "GET", path, safe=True, timeout=timeout)
        )

    async def list(self, *, timeout: Timeout = None) -> list[AsyncTerminal]:
        """The sandbox's terminals, oldest first."""
        page = await self._http.call("list terminals", "GET", self._path, safe=True, timeout=timeout)
        return [AsyncTerminal._new(self._http, raw) for raw in page.get("data", [])]
