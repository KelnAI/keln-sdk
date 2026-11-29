# Portions adapted from openai-python (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
"""The API's objects: plain dataclasses with `raw` for the sandbox and web calls, and `KelnObject` for inference."""

from __future__ import annotations

import base64
import codecs
import json
import os
import struct
from collections.abc import Iterator
from dataclasses import dataclass, field, fields
from typing import TYPE_CHECKING, Any, Generic, Self, TypeVar

from ._errors import KelnApiError, scrub
from ._shared import request_id
from ._sse import ServerSentEvent

if TYPE_CHECKING:
    import httpx2

T = TypeVar("T")


class KelnObject(dict):  # type: ignore[type-arg]
    """An inference answer, read by attribute or by key: `completion.choices[0].message.content` and
    `completion["choices"][0]["message"]["content"]` are the same value. It is a dict, so the answer serializes as it
    came, and a field the API adds later is there without an SDK release.

    A field the answer doesn't carry reads as None by attribute and raises KeyError by key. A name that is also a dict
    method (`items`, `keys`, `values`, `get`, `copy`, `update`, `pop` and the rest) reads as that method by attribute,
    so read a name you chose, such as a decision's question, by key: key access always works. `_request_id` is the
    API's id for the request (`x-keln-request-id`).
    """

    _request_id: str | None

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        object.__setattr__(self, "_request_id", None)

    @classmethod
    def construct(cls, value: Any, request_id: str | None = None) -> Any:
        """`value` with every JSON object inside it a `KelnObject`, lists and scalars as they are."""
        if isinstance(value, dict):
            obj = cls({k: cls.construct(v) for k, v in value.items()})
            object.__setattr__(obj, "_request_id", request_id)
            return obj
        if isinstance(value, list):
            return [cls.construct(v) for v in value]
        return value

    def __getattr__(self, name: str) -> Any:
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        return self.get(name)

    def __setattr__(self, name: str, value: Any) -> None:
        self[name] = value

    def __delattr__(self, name: str) -> None:
        try:
            del self[name]
        except KeyError as e:
            raise AttributeError(name) from e

    def to_dict(self) -> dict[str, Any]:
        """Plain dicts and lists all the way down."""

        def plain(value: Any) -> Any:
            if isinstance(value, dict):
                return {k: plain(v) for k, v in value.items()}
            if isinstance(value, list):
                return [plain(v) for v in value]
            return value

        return plain(self)


class ModelList:
    """`keln.models.list()`: every model a request can name, each a `KelnObject` (`id`, `context_length`, `pricing`,
    `input_modalities`, `output_modalities`, and on some models `reasoning`, `supported_voices` or
    `supported_parameters`). Iterate it, or read `data`. `_request_id` is the API's id for the request."""

    object = "list"

    def __init__(self, answer: KelnObject) -> None:
        data = answer.get("data")
        self.data: list[KelnObject] = data if isinstance(data, list) else []
        self._request_id = answer._request_id
        self._answer = answer

    def __iter__(self) -> Iterator[KelnObject]:
        return iter(self.data)

    def __len__(self) -> int:
        return len(self.data)

    def __getitem__(self, index: int) -> KelnObject:
        return self.data[index]

    def to_dict(self) -> dict[str, Any]:
        """The answer as it came: plain dicts and lists."""
        return self._answer.to_dict()

    def __repr__(self) -> str:
        return f"ModelList({len(self.data)} models)"


class RawResponse(Generic[T]):
    """What a call through `with_raw_response` answers: `parse()` is the answer the call gives without it, and
    `headers` the HTTP response's headers, which say how Keln served the call:
    `x-keln-mode` (`standard` or `lite`), `x-keln-lite-fallback` (why a lite request ran in standard mode),
    `x-keln-inert-params` (the fields Keln accepted and did not act on), and the key's allowance in
    `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests` and `x-ratelimit-reset-requests`. `request_id` is
    the API's id for the request. The body is already read: it is the answer."""

    def __init__(self, parsed: T, response: httpx2.Response) -> None:
        self.http_response = response
        self.headers = response.headers
        self.status_code = response.status_code
        self.request_id = request_id(response.headers)
        self._parsed = parsed

    def parse(self) -> T:
        return self._parsed

    def __repr__(self) -> str:
        return f"<RawResponse {self.status_code} {type(self._parsed).__name__}>"


def decode_base64_embeddings(answer: KelnObject) -> KelnObject:
    """Every base64 `embedding` in `answer["data"]` as a list of floats, in place. The bytes are little-endian 32-bit
    floats, and they decode the same on a machine of either byte order."""
    for item in answer.get("data") or []:
        data = item.get("embedding") if isinstance(item, dict) else None
        if isinstance(data, str):
            raw = base64.b64decode(data)
            item["embedding"] = list(struct.unpack(f"<{len(raw) // 4}f", raw))
    return answer


class SpeechAudio:
    """A speech answer (`keln.audio.speech.create`): the audio (`content`, `read()`, `write_to_file()`) and what it
    cost. The body is the audio, so the usage comes from the answer's headers:
    `usage.prompt_tokens` (text tokens in), `usage.completion_tokens` (audio tokens out), `usage.cost` (USD) and
    `usage.seconds` (the audio's length). `_request_id` is the API's id for the request."""

    def __init__(self, content: bytes, headers: Any, request_id: str | None) -> None:
        def number(name: str, kind: type) -> Any:
            value = headers.get(name)
            try:
                return kind(value) if value is not None else None
            except ValueError:
                return None

        self.content = content
        self.content_type: str | None = headers.get("content-type")
        self.usage = KelnObject.construct({
            "prompt_tokens": number("x-keln-usage-prompt-tokens", int),
            "completion_tokens": number("x-keln-usage-completion-tokens", int),
            "cost": number("x-keln-usage-cost", float),
            "seconds": number("x-keln-audio-seconds", float),
        })
        self._request_id = request_id

    def read(self) -> bytes:
        return self.content

    def write_to_file(self, file: str | os.PathLike[str]) -> None:
        """Write the audio to `file`."""
        with open(file, "wb") as f:
            f.write(self.content)

    def __repr__(self) -> str:
        return f"SpeechAudio({self.content_type}, {len(self.content)} bytes, usage={dict(self.usage)})"


@dataclass
class ApiObject:
    """API fields as attributes, read by name. A field the API left out is None, and one added after this release is
    reachable through `raw`. Fields that are not the API's are `init=False`. A field whose API name differs from its
    attribute says so in `metadata={"api": ...}`."""

    raw: dict[str, Any] = field(init=False, repr=False, compare=False)

    @classmethod
    def _api_values(cls, raw: dict[str, Any]) -> dict[str, Any]:
        return {f.name: raw.get(f.metadata.get("api", f.name)) for f in fields(cls) if f.init}

    @classmethod
    def from_api(cls, raw: dict[str, Any]) -> Self:
        self = cls(**cls._api_values(raw))
        self.raw = raw
        return self

    def _load(self, raw: dict[str, Any]) -> Self:
        """Update the object in place."""
        self.raw = raw
        for name, value in self._api_values(raw).items():
            setattr(self, name, value)
        return self


@dataclass
class WebResult(ApiObject):
    """One page. `published` is the page's date when the search engine has one; a fetched page has none."""

    url: str
    title: str
    content: str
    published: str | None


@dataclass
class WebUsage(ApiObject):
    """What a web call billed: `cost` in USD, and `searches` or `fetches`, whichever it was."""

    cost: float
    searches: int | None
    fetches: int | None


@dataclass
class WebSearchResult(ApiObject):
    """`keln.web.search`: the query as run, and ranked results."""

    id: str
    query: str
    results: list[WebResult]
    usage: WebUsage

    @classmethod
    def _api_values(cls, raw: dict[str, Any]) -> dict[str, Any]:
        values = super()._api_values(raw)
        values["results"] = [WebResult.from_api(r) for r in raw.get("results") or []]
        values["usage"] = WebUsage.from_api(raw.get("usage") or {})
        return values


@dataclass
class WebFetchResult(ApiObject):
    """`keln.web.fetch`: the pages read, and the URLs in `failed` that gave nothing. A call where every URL failed
    bills nothing."""

    id: str
    results: list[WebResult]
    failed: list[str]
    usage: WebUsage

    @classmethod
    def _api_values(cls, raw: dict[str, Any]) -> dict[str, Any]:
        values = super()._api_values(raw)
        values["results"] = [WebResult.from_api(r) for r in raw.get("results") or []]
        values["failed"] = list(raw.get("failed") or [])
        values["usage"] = WebUsage.from_api(raw.get("usage") or {})
        return values


@dataclass
class SandboxTemplate(ApiObject):
    """A template a sandbox can start from, with its default size."""

    name: str
    cpu: int
    memory_mb: int
    disk_mb: int


@dataclass
class FileInfo(ApiObject):
    """What the API says about a path. `name` is set in a directory listing, and `type` is `file`, `dir` or `other`,
    or None after a write, which answers only the path and its size."""

    path: str
    type: str | None
    size: int | None
    modified_at: int | None
    name: str | None


@dataclass
class CommandEvent:
    """One event of a command's stream. `type` is `started`, `stdout`, `stderr`, `exit`, or one added later, which
    passes through with its data in `raw`. `id` is the event's position, stable across reattaches."""

    type: str
    id: str | None = None
    data: bytes | None = None  # stdout, stderr: the output bytes
    ts: int | None = None  # stdout, stderr: when the output was captured, Unix milliseconds
    command_id: str | None = None  # started
    pid: int | None = None  # started
    exit_code: int | None = None  # exit
    signal: int | None = None  # exit
    oom_killed: bool | None = None  # exit
    raw: Any = field(default=None, repr=False)


@dataclass
class CommandResult:
    """A finished command. A non-zero `exit_code` is a result, not an error. `exit_signal` is the signal that ended it,
    named as on a `Command`, where `signal()` is the call that sends one."""

    id: str | None
    exit_code: int | None
    stdout: str
    stderr: str
    exit_signal: int | None
    oom_killed: bool | None


class OutputText:
    """One output stream's text, decoded as it arrives, so a character split across two events stays whole."""

    def __init__(self) -> None:
        self._decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._parts: list[str] = []

    def feed(self, data: bytes, *, final: bool = False) -> str:
        text = self._decoder.decode(data, final)
        self._parts.append(text)
        return text

    def text(self) -> str:
        return "".join(self._parts)


def _malformed(sse: ServerSentEvent, what: str, secret: str) -> KelnApiError:
    return KelnApiError(
        operation="read command events",
        status=None,
        code=None,
        type=None,
        message=scrub(f"an event `{sse.event}` {what}", secret),
        body=scrub(sse.data, secret),
    )


def decode_event(sse: ServerSentEvent, *, secret: str = "") -> CommandEvent:
    """The API's event. A type added after this release is never an error, whatever its data holds. `secret` is
    scrubbed from the error a malformed event raises."""
    try:
        raw = json.loads(sse.data) if sse.data else {}
    except ValueError:
        raw = sse.data
    if sse.event not in ("started", "stdout", "stderr", "exit", "error"):
        return CommandEvent(type=sse.event, id=sse.id, raw=raw)
    if not isinstance(raw, dict):
        raise _malformed(sse, "whose data is not a JSON object", secret)
    event = CommandEvent(type=sse.event, id=sse.id, raw=raw)
    if sse.event == "started":
        event.command_id, event.pid = raw.get("command_id"), raw.get("pid")
    elif sse.event == "exit":
        event.exit_code, event.signal, event.oom_killed = raw.get("exit_code"), raw.get("signal"), raw.get("oom_killed")
    elif sse.event != "error":
        try:
            event.data = base64.b64decode(raw.get("data", ""), validate=True)
        except (ValueError, TypeError) as e:
            raise _malformed(sse, "whose data is not base64", secret) from e
        event.ts = raw.get("ts")
    return event
