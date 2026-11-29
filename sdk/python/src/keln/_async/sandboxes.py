"""Sandboxes: start them, find them, pause, resume and stop them."""

from __future__ import annotations

import asyncio  # async only
import logging
from collections.abc import AsyncGenerator, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from .._errors import KelnError
from .._models import ApiObject, SandboxTemplate
from .._shared import Deadline, drop_none, new_idempotency_key, sandbox_path
from .commands import AsyncCommands
from .files import AsyncFiles
from .http import AsyncHttp, Timeout
from .images import AsyncSandboxImage, AsyncSandboxImages
from .terminals import AsyncTerminals

logger = logging.getLogger("keln")

# The deadline for stopping a sandbox after a failed wait, apart from the caller's `timeout`.
_CLEANUP_TIMEOUT_S = 10.0


def _not_running(sandbox: AsyncSandbox) -> KelnError:
    why = "" if sandbox.end_reason is None else f" (end_reason {sandbox.end_reason})"
    return KelnError(f"Sandbox {sandbox.id} is {sandbox.state}{why}, not running.", code="sandbox_not_running")


@dataclass
class AsyncSandbox(ApiObject):
    """A sandbox. Its API fields are attributes, and `raw` holds the object as the API sent it. New states and reasons
    pass through as strings. It stops when its `async with` block ends. `image` is the image it started from, or None.

    `commands`, `files` and `terminals` hold the calls that work inside it.
    """

    id: str
    object: str
    state: str
    template: str
    image: str | None
    cpu: int
    memory_mb: int
    disk_mb: int
    created_at: int
    started_at: int | None
    expires_at: int
    ended_at: int | None
    paused_at: int | None
    end_reason: str | None
    metadata: dict[str, str]
    network: dict[str, Any]
    ports: list[dict[str, Any]] | None
    port_token: str | None = field(repr=False)
    commands: AsyncCommands = field(init=False, repr=False, compare=False)
    files: AsyncFiles = field(init=False, repr=False, compare=False)
    terminals: AsyncTerminals = field(init=False, repr=False, compare=False)
    _http: AsyncHttp = field(init=False, repr=False, compare=False)

    @classmethod
    def _new(cls, http: AsyncHttp, raw: dict[str, Any]) -> AsyncSandbox:
        sandbox = cls.from_api(raw)
        sandbox._http = http
        sandbox.commands = AsyncCommands(http, sandbox.id)
        sandbox.files = AsyncFiles(http, sandbox.id)
        sandbox.terminals = AsyncTerminals(http, sandbox.id)
        return sandbox

    async def __aenter__(self) -> AsyncSandbox:
        return self

    async def __aexit__(self, *exc_info: Any) -> None:
        # Shielded, as create's cleanup is: an anyio cancel scope cancels again at every await.  # async only
        # Unshielded, that cancel would stop the delete and leave the sandbox running.  # async only
        await asyncio.shield(self.delete())

    @property
    def _path(self) -> str:
        return sandbox_path(self.id)

    async def _settle(self, deadline: Deadline) -> None:
        """Poll until the sandbox leaves `starting`. Only the caller's `timeout` ends the wait."""
        delay = 0.25
        while self.state == "starting":
            left = deadline.left()
            await self._http.sleep(delay if left is None else min(delay, left))
            delay = min(delay * 2, 2.0)
            deadline.check("wait for sandbox")
            await self.refresh(timeout=deadline)

    async def _stop_quietly(self) -> None:
        try:
            await self._http.call("stop sandbox", "DELETE", self._path, safe=True, timeout=_CLEANUP_TIMEOUT_S)
        except KelnError as e:
            logger.warning("keln: could not stop sandbox %s after its wait failed: %s", self.id, type(e).__name__)

    async def refresh(self, *, timeout: Timeout = None) -> AsyncSandbox:
        """Update this object in place."""
        return self._load(await self._http.call("get sandbox", "GET", self._path, safe=True, timeout=timeout))

    async def update(
        self,
        *,
        network: Mapping[str, Any] | None = None,
        ports: Iterable[Mapping[str, Any]] | None = None,
        timeout: Timeout = None,
    ) -> AsyncSandbox:
        """Replace the sandbox's `network`, its `ports`, or both. Each is sent whole: `ports=[]` closes every port."""
        body = drop_none(network=network, ports=None if ports is None else [dict(p) for p in ports])
        return self._load(await self._http.call("update sandbox", "PATCH", self._path, json=body, timeout=timeout))

    async def set_timeout(self, seconds: int, *, timeout: Timeout = None) -> AsyncSandbox:
        """Set `expires_at` to now plus `seconds`, shorter or longer than before."""
        raw = await self._http.call(
            "set sandbox timeout", "POST", f"{self._path}/timeout", json={"timeout_s": seconds}, timeout=timeout
        )
        return self._load(raw)

    async def pause(self, *, timeout: Timeout = None) -> AsyncSandbox:
        """Pause the sandbox with its memory, processes and files kept. Billing stops."""
        return self._load(await self._http.call("pause sandbox", "POST", f"{self._path}/pause", timeout=timeout))

    async def resume(self, *, timeout_s: int | None = None, timeout: Timeout = None) -> AsyncSandbox:
        """Run a paused sandbox again and wait for `running`, as a create does. One that ends paused or stopped raises
        `KelnError` with the code `sandbox_not_running`."""
        deadline = self._http.deadline(timeout)
        body = None if timeout_s is None else {"timeout_s": timeout_s}
        self._load(await self._http.call("resume sandbox", "POST", f"{self._path}/resume", json=body, timeout=deadline))
        await self._settle(deadline)
        if self.state in ("stopped", "paused"):
            raise _not_running(self)
        return self

    async def snapshot(
        self,
        *,
        metadata: Mapping[str, str] | None = None,
        wait: bool = True,
        idempotency_key: str | None = None,
        timeout: Timeout = None,
    ) -> AsyncSandboxImage:
        """Save the sandbox's files as an image and wait until it is `ready` or `failed`, as
        `keln.sandbox_images.create` does. The sandbox keeps running."""
        return await AsyncSandboxImages(self._http).create(
            self.id, metadata=metadata, wait=wait, idempotency_key=idempotency_key, timeout=timeout
        )

    async def delete(self, *, timeout: Timeout = None) -> AsyncSandbox:
        """Stop the sandbox and delete its contents. Stopping a stopped sandbox changes nothing."""
        return self._load(await self._http.call("stop sandbox", "DELETE", self._path, safe=True, timeout=timeout))


class AsyncSandboxes:
    """`keln.sandboxes`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def create(
        self,
        *,
        template: str | None = None,
        image: str | None = None,
        cpu: int | None = None,
        memory_mb: int | None = None,
        timeout_s: int | None = None,
        env: Mapping[str, str] | None = None,
        metadata: Mapping[str, str] | None = None,
        network: Mapping[str, Any] | None = None,
        wait: bool = True,
        idempotency_key: str | None = None,
        timeout: Timeout = None,
    ) -> AsyncSandbox:
        """Start a sandbox and wait for `running`, with no deadline but `timeout`. `wait=False` returns at once.

        `image`, one of your images that is `ready`, goes instead of `template`: the sandbox starts with the image's
        files, at the image's size unless `cpu` or `memory_mb` are given.

        `timeout_s` is how long the sandbox lives. `timeout` is how long this call may take. A sandbox that does not
        reach `running` raises `KelnError` with the code `sandbox_not_running`. A wait that fails, runs out or is
        cancelled stops the sandbox, since nothing else holds it: when the wait runs out, `create` stops the sandbox
        before it raises, which can take a few seconds more. During the first request nothing names the sandbox yet, so
        one that ends there can leave it running to its `timeout_s`: `create` again with your own `idempotency_key` to
        get it.
        """
        deadline = self._http.deadline(timeout)
        body = drop_none(
            template=template,
            image=image,
            cpu=cpu,
            memory_mb=memory_mb,
            timeout_s=timeout_s,
            env=env,
            metadata=metadata,
            network=network,
        )
        headers = {"Idempotency-Key": idempotency_key or new_idempotency_key()}
        raw = await self._http.call(
            "create sandbox", "POST", "/v1/sandboxes", json=body, headers=headers, safe=True, timeout=deadline
        )
        sandbox = AsyncSandbox._new(self._http, raw)
        if not wait:
            return sandbox
        try:
            await sandbox._settle(deadline)
        except BaseException:
            await asyncio.shield(sandbox._stop_quietly())
            raise
        if sandbox.state == "stopped":
            raise _not_running(sandbox)
        return sandbox

    async def get(self, sandbox_id: str, *, timeout: Timeout = None) -> AsyncSandbox:
        """Any sandbox of this workspace, stopped ones too."""
        raw = await self._http.call("get sandbox", "GET", sandbox_path(sandbox_id), safe=True, timeout=timeout)
        return AsyncSandbox._new(self._http, raw)

    async def list(
        self,
        *,
        state: str | Iterable[str] | None = None,
        metadata: Mapping[str, str] | None = None,
        limit: int | None = None,
        timeout: Timeout = None,
    ) -> AsyncGenerator[AsyncSandbox, None]:
        """Iterate every sandbox that matches, newest first, across every page. `limit` is the size of a page.
        Without `state`, lists sandboxes that are starting, running or paused."""
        deadline = self._http.deadline(timeout)
        params: dict[str, Any] = {f"metadata[{key}]": value for key, value in (metadata or {}).items()}
        if state is not None:
            params["state"] = state if isinstance(state, str) else ",".join(state)
        if limit is not None:
            params["limit"] = limit
        while True:
            page = await self._http.call(
                "list sandboxes", "GET", "/v1/sandboxes", params=params, safe=True, timeout=deadline
            )
            for raw in page.get("data", []):
                yield AsyncSandbox._new(self._http, raw)
            cursor = page.get("next_cursor")
            if not page.get("has_more") or not cursor:
                return
            params["after"] = cursor


class AsyncTemplates:
    """`keln.templates`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def list(self, *, timeout: Timeout = None) -> list[SandboxTemplate]:
        """The templates a sandbox can start from, with their default sizes."""
        page = await self._http.call("list templates", "GET", "/v1/sandbox-templates", safe=True, timeout=timeout)
        return [SandboxTemplate.from_api(raw) for raw in page.get("data", [])]
