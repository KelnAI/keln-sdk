"""Commands in a sandbox: run one to its end, stream its events, or start it in the background."""

from __future__ import annotations

import inspect  # async only
from collections.abc import AsyncGenerator, Callable, Mapping, Sequence
from contextlib import aclosing
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote

from .._errors import KelnError
from .._models import ApiObject, CommandEvent, CommandResult, OutputText
from .._shared import drop_none, new_idempotency_key, sandbox_path
from .http import AsyncHttp, Timeout

OutputCallback = Callable[[str], Any]


async def _emit(callback: OutputCallback | None, text: str) -> None:
    if callback is not None and text:
        result = callback(text)
        if inspect.isawaitable(result):  # async only
            await result  # async only


async def _collect(
    events: AsyncGenerator[CommandEvent, None], on_stdout: OutputCallback | None, on_stderr: OutputCallback | None
) -> CommandResult:
    """A command's events as one result. Callbacks see the same text the result holds, as it arrives."""
    stdout, stderr = OutputText(), OutputText()
    command_id = None
    async with aclosing(events):
        async for event in events:
            if event.type == "started":
                command_id = event.command_id
            elif event.type == "stdout":
                await _emit(on_stdout, stdout.feed(event.data or b""))
            elif event.type == "stderr":
                await _emit(on_stderr, stderr.feed(event.data or b""))
            elif event.type == "exit":
                await _emit(on_stdout, stdout.feed(b"", final=True))
                await _emit(on_stderr, stderr.feed(b"", final=True))
                return CommandResult(
                    id=command_id,
                    exit_code=event.exit_code,
                    stdout=stdout.text(),
                    stderr=stderr.text(),
                    exit_signal=event.signal,
                    oom_killed=event.oom_killed,
                )
    raise KelnError("A command's event stream ended before it reported the command's exit")


def _body(cmd: str | Sequence[str], **options: Any) -> dict[str, Any]:
    """`cmd` as a shell line (`command`) or a program and its arguments (`argv`), with the options the caller set."""
    return {**({"command": cmd} if isinstance(cmd, str) else {"argv": list(cmd)}), **drop_none(**options)}


@dataclass
class AsyncCommand(ApiObject):
    """A command. Its API fields are attributes, except `signal`, the signal that ended it, which is `exit_signal`
    here because `signal()` sends one. `raw` holds the object as the API sent it."""

    id: str
    object: str
    sandbox_id: str
    state: str
    argv: list[str]
    exit_code: int | None
    exit_signal: int | None = field(metadata={"api": "signal"})
    oom_killed: bool | None
    stdin: bool
    started_at: int
    ended_at: int | None
    _http: AsyncHttp = field(init=False, repr=False, compare=False)

    @classmethod
    def _new(cls, http: AsyncHttp, raw: dict[str, Any]) -> AsyncCommand:
        command = cls.from_api(raw)
        command._http = http
        return command

    @property
    def _path(self) -> str:
        return f"{sandbox_path(self.sandbox_id)}/commands/{quote(self.id, safe='')}"

    async def refresh(self, *, timeout: Timeout = None) -> AsyncCommand:
        """Update this object in place."""
        return self._load(await self._http.call("get command", "GET", self._path, safe=True, timeout=timeout))

    def events(
        self, *, last_event_id: str | None = None, timeout: Timeout = None
    ) -> AsyncGenerator[CommandEvent, None]:
        """Iterate the command's events: from the start, or after `last_event_id`. Reattaches by itself."""
        return self._http.follow(self.sandbox_id, command_id=self.id, last_event_id=last_event_id, timeout=timeout)

    async def wait(
        self,
        *,
        on_stdout: OutputCallback | None = None,
        on_stderr: OutputCallback | None = None,
        timeout: Timeout = None,
    ) -> CommandResult:
        """Wait for the exit and return the command's whole output."""
        result = await _collect(self.events(timeout=timeout), on_stdout, on_stderr)
        self.state, self.exit_code = "exited", result.exit_code
        self.exit_signal, self.oom_killed = result.exit_signal, result.oom_killed
        return result

    async def kill(self, *, timeout: Timeout = None) -> AsyncCommand:
        """Send SIGKILL. Killing an exited command changes nothing."""
        return self._load(await self._http.call("kill command", "DELETE", self._path, safe=True, timeout=timeout))

    async def signal(self, signal: int | str, *, timeout: Timeout = None) -> AsyncCommand:
        """Send a signal: a name (`SIGTERM`, `TERM`) or a number (15)."""
        raw = await self._http.call(
            "signal command", "POST", f"{self._path}/signal", json={"signal": signal}, timeout=timeout
        )
        return self._load(raw)

    async def write(self, data: bytes | str, *, timeout: Timeout = None) -> None:
        """Write to the command's stdin. It needs `stdin=True` at the start."""
        await self._http.call(
            "write to stdin",
            "POST",
            f"{self._path}/stdin",
            content=data.encode() if isinstance(data, str) else bytes(data),
            headers={"Content-Type": "application/octet-stream"},
            timeout=timeout,
        )

    async def close_stdin(self, *, timeout: Timeout = None) -> None:
        """Send end-of-file. Closing a closed stdin changes nothing."""
        await self._http.call("close stdin", "POST", f"{self._path}/stdin/close", timeout=timeout)


class AsyncCommands:
    """`sandbox.commands`. `cmd` is a shell line run through `bash -lc`, or a program and its arguments run directly.

    `timeout` is a deadline for waiting here, and the command keeps running past it. `timeout_s` is the API's own:
    the sandbox kills the command after that many seconds.
    """

    def __init__(self, http: AsyncHttp, sandbox_id: str) -> None:
        self._http = http
        self._sandbox_id = sandbox_id
        self._path = f"{sandbox_path(sandbox_id)}/commands"

    async def run(
        self,
        cmd: str | Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        user: str | None = None,
        timeout_s: int | None = None,
        stdin: bool | None = None,
        on_stdout: OutputCallback | None = None,
        on_stderr: OutputCallback | None = None,
        idempotency_key: str | None = None,
        timeout: Timeout = None,
    ) -> CommandResult:
        """Run a command to its exit and return its output. A non-zero exit is a result, not an exception."""
        events = self.stream(
            cmd,
            cwd=cwd,
            env=env,
            user=user,
            timeout_s=timeout_s,
            stdin=stdin,
            idempotency_key=idempotency_key,
            timeout=timeout,
        )
        return await _collect(events, on_stdout, on_stderr)

    def stream(
        self,
        cmd: str | Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        user: str | None = None,
        timeout_s: int | None = None,
        stdin: bool | None = None,
        idempotency_key: str | None = None,
        timeout: Timeout = None,
    ) -> AsyncGenerator[CommandEvent, None]:
        """Run a command and iterate its events: `started`, `stdout`, `stderr`, `exit`. Reattaches by itself."""
        body = _body(cmd, cwd=cwd, env=env, user=user, timeout_s=timeout_s, stdin=stdin)
        key = idempotency_key or new_idempotency_key()
        return self._http.follow(self._sandbox_id, body=body, key=key, timeout=timeout)

    async def start(
        self,
        cmd: str | Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        user: str | None = None,
        timeout_s: int | None = None,
        stdin: bool | None = None,
        idempotency_key: str | None = None,
        timeout: Timeout = None,
    ) -> AsyncCommand:
        """Start a command in the background and return it at once."""
        body = _body(cmd, cwd=cwd, env=env, user=user, timeout_s=timeout_s, stdin=stdin, background=True)
        headers = {"Idempotency-Key": idempotency_key or new_idempotency_key()}
        raw = await self._http.call(
            "start command", "POST", self._path, json=body, headers=headers, safe=True, timeout=timeout
        )
        return AsyncCommand._new(self._http, raw)

    async def get(self, command_id: str, *, timeout: Timeout = None) -> AsyncCommand:
        path = f"{self._path}/{quote(command_id, safe='')}"
        raw = await self._http.call("get command", "GET", path, safe=True, timeout=timeout)
        return AsyncCommand._new(self._http, raw)

    async def list(self, *, timeout: Timeout = None) -> list[AsyncCommand]:
        """The commands started in this sandbox, running and exited, newest first."""
        page = await self._http.call("list commands", "GET", self._path, safe=True, timeout=timeout)
        return [AsyncCommand._new(self._http, raw) for raw in page.get("data", [])]
