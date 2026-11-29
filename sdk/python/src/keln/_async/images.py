"""Images: a sandbox's files, saved so new sandboxes start from them. `keln.images` is image generation."""

from __future__ import annotations

import asyncio  # async only
import logging
from collections.abc import AsyncGenerator, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from .._errors import KelnError
from .._models import ApiObject
from .._shared import Deadline, drop_none, image_path, new_idempotency_key, sandbox_path
from .http import AsyncHttp, Timeout

logger = logging.getLogger("keln")

# The deadline for deleting an image after a failed wait, apart from the caller's `timeout`.
_CLEANUP_TIMEOUT_S = 10.0


@dataclass
class AsyncSandboxImage(ApiObject):
    """An image of a sandbox's files. Start sandboxes from it with `keln.sandboxes.create(image=image.id)`. Its API
    fields are attributes, and `raw` holds the object as the API sent it. New states and error codes pass through as
    strings. `error` says why a `failed` image failed, as the API's `{"code", "message"}`."""

    id: str
    object: str
    state: str
    sandbox_id: str
    template: str
    cpu: int
    memory_mb: int
    disk_mb: int
    size_bytes: int | None
    created_at: int
    ready_at: int | None
    error: dict[str, Any] | None
    metadata: dict[str, str]
    _http: AsyncHttp = field(init=False, repr=False, compare=False)

    @classmethod
    def _new(cls, http: AsyncHttp, raw: dict[str, Any]) -> AsyncSandboxImage:
        image = cls.from_api(raw)
        image._http = http
        return image

    @property
    def _path(self) -> str:
        return image_path(self.id)

    async def _settle(self, deadline: Deadline) -> None:
        """Poll until the image leaves `creating`. Only the caller's `timeout` ends the wait."""
        delay = 0.25
        while self.state == "creating":
            left = deadline.left()
            await self._http.sleep(delay if left is None else min(delay, left))
            delay = min(delay * 2, 2.0)
            deadline.check("wait for image")
            await self.refresh(timeout=deadline)

    async def _delete_quietly(self) -> None:
        try:
            await self._http.call("delete image", "DELETE", self._path, safe=True, timeout=_CLEANUP_TIMEOUT_S)
        except KelnError as e:
            logger.warning("keln: could not delete image %s after its wait failed: %s", self.id, type(e).__name__)

    async def refresh(self, *, timeout: Timeout = None) -> AsyncSandboxImage:
        """Update this object in place."""
        return self._load(await self._http.call("get image", "GET", self._path, safe=True, timeout=timeout))

    async def wait(self, *, timeout: Timeout = None) -> AsyncSandboxImage:
        """Poll until the image leaves `creating`: `ready`, or `failed` with `error` saying why. A failed image is a
        result, not an exception. Only `timeout` ends the wait, and it ends only the waiting, not the save."""
        await self._settle(self._http.deadline(timeout))
        return self

    async def delete(self, *, timeout: Timeout = None) -> AsyncSandboxImage:
        """Delete the image; its storage billing ends now. Sandboxes started from it keep running."""
        return self._load(await self._http.call("delete image", "DELETE", self._path, safe=True, timeout=timeout))


class AsyncSandboxImages:
    """`keln.sandbox_images`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def create(
        self,
        sandbox_id: str,
        *,
        metadata: Mapping[str, str] | None = None,
        wait: bool = True,
        idempotency_key: str | None = None,
        timeout: Timeout = None,
    ) -> AsyncSandboxImage:
        """Save a running sandbox's files (its whole disk, not its memory or processes) as an image, and wait until it
        is `ready` or `failed`, with no deadline but `timeout`. `wait=False` returns it `creating`, at once.

        A failed image is returned, with `error` saying why. The sandbox keeps running. Environment variables set
        through the API are not saved; files are. A wait that fails, runs out or is cancelled deletes the image, since
        nothing else holds it: when the wait runs out, the call deletes the image before it raises, which can take a few
        seconds more. During the first request nothing names the image yet, so one that ends there can leave it saved:
        `create` again with your own `idempotency_key` to get it.
        """
        deadline = self._http.deadline(timeout)
        headers = {"Idempotency-Key": idempotency_key or new_idempotency_key()}
        raw = await self._http.call(
            "save image",
            "POST",
            f"{sandbox_path(sandbox_id)}/snapshot",
            json=drop_none(metadata=metadata),
            headers=headers,
            safe=True,
            timeout=deadline,
        )
        image = AsyncSandboxImage._new(self._http, raw)
        if not wait:
            return image
        try:
            await image._settle(deadline)
        except BaseException:
            await asyncio.shield(image._delete_quietly())
            raise
        return image

    async def get(self, image_id: str, *, timeout: Timeout = None) -> AsyncSandboxImage:
        """Any image of this workspace that is not deleted."""
        raw = await self._http.call("get image", "GET", image_path(image_id), safe=True, timeout=timeout)
        return AsyncSandboxImage._new(self._http, raw)

    async def list(
        self,
        *,
        state: str | Iterable[str] | None = None,
        limit: int | None = None,
        timeout: Timeout = None,
    ) -> AsyncGenerator[AsyncSandboxImage, None]:
        """Iterate every image that matches, newest first, across every page. `limit` is the size of a page. Without
        `state`, lists images that are creating, ready or failed."""
        deadline = self._http.deadline(timeout)
        params: dict[str, Any] = {}
        if state is not None:
            params["state"] = state if isinstance(state, str) else ",".join(state)
        if limit is not None:
            params["limit"] = limit
        while True:
            page = await self._http.call("list images", "GET", "/v1/images", params=params, safe=True, timeout=deadline)
            for raw in page.get("data", []):
                yield AsyncSandboxImage._new(self._http, raw)
            cursor = page.get("next_cursor")
            if not page.get("has_more") or not cursor:
                return
            params["after"] = cursor

    async def delete(self, image_id: str, *, timeout: Timeout = None) -> AsyncSandboxImage:
        """Delete an image; its storage billing ends now. Sandboxes started from it keep running. It answers the image
        `deleted`, and after that the image is a `404 image_not_found`."""
        raw = await self._http.call("delete image", "DELETE", image_path(image_id), safe=True, timeout=timeout)
        return AsyncSandboxImage._new(self._http, raw)
