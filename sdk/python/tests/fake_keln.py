"""A fake Keln Sandbox API for the unit tests, answering in the API's own shapes.

It runs on a thread of its own with its own event loop, so the sync client can block on it and the async client can
wait for it. HTTP reaches it two ways, and the tests run over both: `fake.transport`, injected into the client, and
`fake.serve_http()`, a real socket on localhost. Terminal sockets go to a real local WebSocket server speaking the
published framing, so the SDK's own socket code runs unchanged.

Every operation of the API answers. Tests add their own command handlers and terminal programs, inject HTTP
errors and transport failures, and drop streams and sockets.
"""

from __future__ import annotations

import asyncio
import base64
import concurrent.futures
import http.server
import json
import posixpath
import random
import socket
import string
import threading
import time
from collections.abc import Awaitable, Callable, Iterator
from dataclasses import dataclass, field
from typing import Any

import httpx2
from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.datastructures import Headers
from websockets.http11 import Request, Response


def new_id(prefix: str) -> str:
    return prefix + "".join(random.choices(string.ascii_lowercase + string.digits, k=20))


@dataclass
class CmdResult:
    stdout: bytes = b""
    stderr: bytes = b""
    exit_code: int | None = 0
    signal: int | None = None
    oom_killed: bool = False
    hang: bool = False  # never exits on its own; a kill ends it with SIGKILL
    echo_stdin: bool = False  # stdin comes back on stdout, and closing stdin exits 0
    steps: list[tuple[float, str, bytes]] | None = None  # (seconds to wait, stream, bytes), then the exit


@dataclass
class FakeCommand:
    id: str
    argv: list[str]
    body: dict[str, Any]
    events: list[tuple[int, str, dict[str, Any]]] = field(default_factory=list)
    exited: bool = False
    killed: bool = False
    stdin_open: bool = False
    stdin: bytes = b""
    echo_stdin: bool = False
    signals: list[int | str] = field(default_factory=list)
    task: asyncio.Task[None] | None = None
    started_at: int = field(default_factory=lambda: int(time.time()))

    def add(self, event: str, data: dict[str, Any]) -> None:
        self.events.append((len(self.events) + 1, event, data))

    def emit(self, stream: str, data: bytes) -> None:
        ts = int(time.time() * 1000)
        for line in data.splitlines(keepends=True):
            self.add(stream, {"data": base64.b64encode(line).decode(), "ts": ts})

    def finish(self, exit_code: int | None, signal: int | None = None, oom_killed: bool = False) -> None:
        if not self.exited:
            self.add("exit", {"exit_code": exit_code, "signal": signal, "oom_killed": oom_killed})
            self.exited = True
            self.stdin_open = False

    def api(self, sandbox_id: str) -> dict[str, Any]:
        exit_ev = next((d for _, n, d in self.events if n == "exit"), None)
        return {"id": self.id, "object": "command", "sandbox_id": sandbox_id,
                "state": "exited" if self.exited else "running", "argv": self.argv,
                "exit_code": exit_ev["exit_code"] if exit_ev else None,
                "signal": exit_ev["signal"] if exit_ev else None,
                "oom_killed": bool(exit_ev and exit_ev["oom_killed"]), "stdin": self.stdin_open,
                "started_at": self.started_at, "ended_at": int(time.time()) if self.exited else None}


@dataclass
class FakeTerminal:
    """A program on a pseudo-terminal. Output written before the first socket attaches is held; later output with no
    socket attached is lost."""

    id: str
    body: dict[str, Any]
    argv: list[str]
    state: str = "running"
    exit_code: int | None = None
    cols: int = 80
    rows: int = 24
    input: asyncio.Queue[bytes] = field(default_factory=asyncio.Queue)
    held: list[bytes] = field(default_factory=list)
    sockets: set[ServerConnection] = field(default_factory=set)
    attached_once: bool = False
    inputs: list[bytes] = field(default_factory=list)
    killed: bool = False
    task: asyncio.Task[None] | None = None
    drops: dict[int, int] = field(default_factory=dict)  # socket id -> output frames before it is dropped
    send_exit_frame: bool = True
    created_at: int = field(default_factory=lambda: int(time.time()))
    _pending: bytes = b""

    def api(self, sandbox_id: str) -> dict[str, Any]:
        return {"id": self.id, "object": "terminal", "sandbox_id": sandbox_id, "state": self.state, "cols": self.cols,
                "rows": self.rows, "exit_code": self.exit_code, "created_at": self.created_at,
                "ended_at": int(time.time()) if self.state == "exited" else None}

    async def read(self) -> bytes:
        if self._pending:
            data, self._pending = self._pending, b""
            return data
        return await self.input.get()

    async def read_line(self) -> bytes:
        buf = b""
        while b"\n" not in buf:
            buf += await self.read()
        line, _, rest = buf.partition(b"\n")
        self._pending = rest + self._pending
        return line

    async def write(self, data: bytes) -> None:
        if not self.sockets:
            if not self.attached_once:
                self.held.append(data)
            return
        for ws in list(self.sockets):
            try:
                await ws.send(b"\x00" + data)
                left = self.drops.get(id(ws))
                if left is not None:
                    self.drops[id(ws)] = left - 1
                    if left - 1 <= 0:  # the connection drops while the program runs
                        self.sockets.discard(ws)
                        del self.drops[id(ws)]  # a later socket may get this id once this one is freed
                        await ws.close(1011, "terminal connection lost")
            except Exception:
                self.sockets.discard(ws)

    async def exit(self, code: int | None) -> None:
        self.state, self.exit_code = "exited", code
        for ws in list(self.sockets):
            try:
                if code is not None and self.send_exit_frame:
                    await ws.send(b"\x03" + int(code).to_bytes(4, "big", signed=True))
                await ws.close(1000, f"exit:{code}" if code is not None else "session terminated")
            except Exception:
                pass


@dataclass
class FakeSandbox:
    id: str
    body: dict[str, Any]
    state: str = "running"
    starting_polls: int = 0
    end_reason: str | None = None
    files: dict[str, bytes] = field(default_factory=dict)
    dirs: set[str] = field(default_factory=lambda: {"/", "/tmp", "/home", "/home/user"})
    commands: dict[str, FakeCommand] = field(default_factory=dict)
    terminals: dict[str, FakeTerminal] = field(default_factory=dict)
    command_keys: dict[str, tuple[str, str]] = field(default_factory=dict)  # Idempotency-Key -> (body, command id)
    ports: list[dict[str, Any]] = field(default_factory=list)
    port_token: str | None = None
    created_at: int = field(default_factory=lambda: int(time.time()))
    expires_at: int | None = None
    paused_at: int | None = None
    network: dict[str, Any] | None = None

    def api(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "object": "sandbox",
            "state": self.state,
            "template": self.body.get("template", "base"),
            "image": self.body.get("image"),
            "cpu": self.body.get("cpu", 1),
            "memory_mb": self.body.get("memory_mb", 1024),
            "disk_mb": 10240,
            "created_at": self.created_at,
            "started_at": self.created_at if self.state != "starting" else None,
            "expires_at": self.expires_at or self.created_at + int(self.body.get("timeout_s", 300)),
            "ended_at": int(time.time()) if self.state == "stopped" else None,
            "paused_at": self.paused_at,
            "end_reason": self.end_reason,
            "metadata": self.body.get("metadata", {}),
            "network": self.network or self.body.get("network", {"internet": True}),
            "ports": [dict(p) for p in self.ports],
            "port_token": self.port_token,
        }

    def mkdir(self, path: str) -> None:
        path = posixpath.normpath(path)
        while path not in self.dirs:
            self.dirs.add(path)
            path = posixpath.dirname(path)

    def put(self, path: str, data: bytes) -> None:
        self.mkdir(posixpath.dirname(path))
        self.files[path] = data


Handler = Callable[[FakeSandbox, FakeCommand], "CmdResult | None"]
TerminalProgram = Callable[[FakeTerminal], Awaitable["int | None"]]

# What a saved image's storage starts at, before the files written into the sandbox.
IMAGE_BASE_BYTES = 1_073_741_824


@dataclass
class FakeImage:
    id: str
    sandbox_id: str
    template: str
    cpu: int
    memory_mb: int
    metadata: dict[str, str]
    files: dict[str, bytes]  # the sandbox's files and directories when it was saved
    dirs: set[str]
    state: str = "creating"
    polls_left: int = 0  # GETs that still answer `creating` before it settles
    settles_as: str = "ready"
    settle_error: dict[str, str] | None = None
    created_at: int = field(default_factory=lambda: int(time.time()))
    ready_at: int | None = None
    size_bytes: int | None = None
    error: dict[str, str] | None = None

    def settle(self) -> None:
        self.state, self.error = self.settles_as, self.settle_error
        if self.state == "ready":
            self.ready_at = int(time.time())
            self.size_bytes = IMAGE_BASE_BYTES + sum(len(data) for data in self.files.values())

    def api(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "object": "image",
            "state": self.state,
            "sandbox_id": self.sandbox_id,
            "template": self.template,
            "cpu": self.cpu,
            "memory_mb": self.memory_mb,
            "disk_mb": 10240,
            "size_bytes": self.size_bytes,
            "created_at": self.created_at,
            "ready_at": self.ready_at,
            "error": self.error,
            "metadata": self.metadata,
        }


def default_shell(sbx: FakeSandbox, cmd: FakeCommand) -> CmdResult:
    """The few commands the tests run."""
    argv = cmd.argv
    script = argv[2] if len(argv) >= 3 and argv[:2] == ["bash", "-lc"] else " ".join(argv)
    if script.startswith("echo "):
        return CmdResult(stdout=script[5:].encode() + b"\n")
    if script.startswith("exit "):
        return CmdResult(exit_code=int(script[5:]))
    if script.startswith("sleep"):
        return CmdResult(hang=True)
    if script == "cat":
        return CmdResult(hang=True, echo_stdin=True)
    return CmdResult(stderr=f"bash: {script}: command not found\n".encode(), exit_code=127)


async def default_terminal_program(term: FakeTerminal) -> int | None:
    argv = term.argv
    script = argv[2] if len(argv) >= 3 and argv[:2] == ["bash", "-lc"] else " ".join(argv)
    if script.startswith("echo "):
        await term.write(script[5:].encode() + b"\r\n")
        return 0
    if script.startswith("exit "):
        return int(script[5:])
    if script == "read line; echo got:$line":
        line = await term.read_line()
        await term.write(line + b"\r\n")  # the terminal echoes what was typed
        await term.write(b"got:" + line + b"\r\n")
        return 0
    if script == "cat":
        while True:
            data = await term.read()
            if b"\x04" in data:
                return 0
            await term.write(data.replace(b"\n", b"\r\n"))
    if script == "sleep":
        await asyncio.Event().wait()
    await term.write(f"fake: {script}: not emulated\r\n".encode())
    return 127


async def odd_frames_program(term: FakeTerminal) -> int:
    """Waits for a line, then sends what the protocol ignores before its output."""
    await term.read_line()
    for ws in list(term.sockets):
        await ws.send("a text frame")
        await ws.send(b"\x07unknown")
        await ws.send(b"")
    await term.write(b"real output")
    return 5


async def abrupt_exit_program(term: FakeTerminal) -> int:
    """Waits for a line, then ends with a close that says nothing about its exit."""
    await term.read_line()
    term.state, term.exit_code = "exited", 4
    for ws in list(term.sockets):
        await ws.close(1011, "terminal connection lost")
    return 4


def printing_program(data: bytes) -> TerminalProgram:
    """Waits for a line, then writes `data` as one frame."""

    async def program(term: FakeTerminal) -> int:
        await term.read_line()
        await term.write(data)
        return 0

    return program


@dataclass
class Fault:
    method: str
    path_suffix: str  # matched against the end of the URL path ("" matches every path of `method`)
    status: int | None = None  # None: a transport error instead of an answer
    code: str = "backend_error"
    message: str = "Injected by the test."
    param: str | None = None
    retry_after: int | None = None
    times: int = 1
    after_handling: bool = False  # a transport error after the server acted: a lost answer
    hold: float = 0.0  # seconds before it strikes
    only_holds: bool = False  # after the hold, the request is answered as usual


TEMPLATES = [{"object": "sandbox_template", "name": "base", "cpu": 1, "memory_mb": 1024, "disk_mb": 10240}]


class FakeKeln:
    def __init__(self, api_key: str = "sk-keln-test-key") -> None:
        self.api_key = api_key
        self.sandboxes: dict[str, FakeSandbox] = {}
        self.requests: list[dict[str, Any]] = []
        self.faults: list[Fault] = []
        self.start_mode = "running"  # or "starting": 202, then running after `starting_polls` GETs
        self.resume_mode = "running"  # or "starting": the same for a resume
        self.starting_polls = 2
        self.starts_as = "running"  # what a starting sandbox becomes
        self.start_wait = 0.0  # seconds a call to a starting sandbox waits, saying nothing, before the sandbox runs
        self.stop_while_starting = False
        self.answer: Callable[[httpx2.Request], httpx2.Response] | None = None  # answers every request when set
        self.handlers: list[Handler] = []  # tried in order before default_shell; return None to pass
        self.stream_drops: list[int | None] = []  # per command stream, in order: drop after N events
        self.drop_mode = "eof"  # eof: ends the body. error: breaks it. silent: stops sending. cut: halves an event
        self.error_events: list[tuple[int, dict[str, Any]]] = []  # (after N events, error object) per stream
        self.extra_events: list[tuple[str, str]] = []  # (event, raw data) sent right after `started`
        self.pings = True
        self.send_command_id_header = True
        self.idempotency: dict[str, str] = {}
        self.images: dict[str, FakeImage] = {}  # oldest first; a deleted image leaves
        self.image_polls = 0  # GETs a new image answers `creating` before it settles
        self.image_settles_as = "ready"  # or "failed", with `image_error`, or a state added later
        self.image_error: dict[str, str] | None = None
        self.image_limit = 20  # images that are creating or ready a workspace may hold
        self.image_keys: dict[tuple[str, str], tuple[dict[str, Any], FakeImage]] = {}  # (sandbox, key) -> first save
        self.terminal_program: TerminalProgram = default_terminal_program
        self.ws_refusals: list[tuple[int, str]] = []  # (status, code) for the next socket upgrades
        self.ws_refusal_headers: list[tuple[str, str]] = []  # more headers on each refusal, repeats allowed
        self.ws_drop_after_frames: list[int] = []  # per socket, in order: close abnormally after N output frames
        self.ws_attaches: list[dict[str, Any]] = []
        self.ws_delay = 0.0  # seconds each socket upgrade waits before it is answered
        self.opened_streams = 0
        self.closed_streams = 0
        self.exit_frames = True  # False: the exit code arrives only as the close reason `exit:<code>`
        self.closed = False
        self.ws_port = 0
        self._server: Server | None = None
        self._bridge: _BridgeServer | None = None
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="fake-keln", daemon=True)

    # ------------------------------------------------------------------------------------------------- lifecycle

    def start(self) -> None:
        self._thread.start()
        asyncio.run_coroutine_threadsafe(self._start_sockets(), self._loop).result()

    async def _start_sockets(self) -> None:
        self._server = await serve(self._ws_handler, "127.0.0.1", 0, process_request=self._ws_process_request,
                                   max_size=None)
        self.ws_port = next(iter(self._server.sockets)).getsockname()[1]

    def stop(self) -> None:
        self.closed = True
        if self._bridge is not None:
            self._bridge.shutdown()
            self._bridge.server_close()
        asyncio.run_coroutine_threadsafe(self._stop_sockets(), self._loop).result()
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join()
        self._loop.close()

    async def _stop_sockets(self) -> None:
        for sbx in self.sandboxes.values():
            for t in [*(c.task for c in sbx.commands.values()), *(t.task for t in sbx.terminals.values())]:
                if t is not None and not t.done():
                    t.cancel()
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.ws_port}"

    @property
    def transport(self) -> FakeTransport:
        return FakeTransport(self)

    def serve_http(self) -> str:
        """The API on a real socket. Terminal sockets stay at `base_url`."""
        self._bridge = _BridgeServer(("127.0.0.1", 0), _Bridge)
        self._bridge.fake = self
        threading.Thread(target=self._bridge.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        return f"http://127.0.0.1:{self._bridge.server_address[1]}"

    def submit(self, request: httpx2.Request) -> concurrent.futures.Future[httpx2.Response]:
        return asyncio.run_coroutine_threadsafe(self.handle(request), self._loop)

    def settle(self) -> None:
        """Give the fake's own loop a moment, so a program started just now has run."""
        asyncio.run_coroutine_threadsafe(asyncio.sleep(0.02), self._loop).result()

    # ------------------------------------------------------------------------------------------------- helpers

    def only_sandbox(self) -> FakeSandbox:
        assert len(self.sandboxes) == 1, list(self.sandboxes)
        return next(iter(self.sandboxes.values()))

    def only_image(self) -> FakeImage:
        assert len(self.images) == 1, list(self.images)
        return next(iter(self.images.values()))

    def add_image(self, sbx: FakeSandbox, state: str = "ready", metadata: dict[str, str] | None = None) -> FakeImage:
        """An image of `sbx` made directly, as if saved earlier."""
        info = sbx.api()
        image = FakeImage(id=new_id("img_"), sandbox_id=sbx.id, template=info["template"], cpu=info["cpu"],
                          memory_mb=info["memory_mb"], metadata=dict(metadata or {}), files=dict(sbx.files),
                          dirs=set(sbx.dirs))
        if state == "ready":
            image.settle()
        else:
            image.state = state
        self.images[image.id] = image
        return image

    def requests_to(self, method: str, suffix: str = "") -> list[dict[str, Any]]:
        return [r for r in self.requests if r["method"] == method and r["path"].endswith(suffix)]

    def stream_requests(self) -> list[dict[str, Any]]:
        """Every request for a command's events: the start and the reattaches, in order."""
        return [r for r in self.requests if r["path"].endswith(("/commands", "/events"))
                and (r["method"] == "GET") == r["path"].endswith("/events")]

    @staticmethod
    def error_body(status: int, code: str, message: str = "Fake error.", param: str | None = None) -> dict[str, Any]:
        kind = {400: "invalid_request_error", 401: "authentication_error", 402: "payment_required_error",
                403: "permission_error", 404: "not_found_error", 409: "conflict_error", 429: "rate_limit_error",
                502: "api_error", 503: "unavailable_error"}.get(status, "api_error")
        return {"error": {"type": kind, "code": code, "message": message, "param": param}}

    @classmethod
    def error(cls, status: int, code: str, message: str = "Fake error.", param: str | None = None,
              retry_after: int | None = None) -> httpx2.Response:
        headers = {"retry-after": str(retry_after)} if retry_after is not None else {}
        return httpx2.Response(status, headers=headers, json=cls.error_body(status, code, message, param))

    def _fault(self, method: str, path: str) -> Fault | None:
        for f in self.faults:
            if f.method == method and path.endswith(f.path_suffix) and f.times > 0:
                f.times -= 1
                return f
        return None

    # ------------------------------------------------------------------------------------------------- routing

    async def handle(self, request: httpx2.Request) -> httpx2.Response:
        body = request.content
        try:
            parsed = json.loads(body) if body and request.headers.get("content-type", "").startswith(
                "application/json") else None
        except json.JSONDecodeError:
            parsed = None
        path = request.url.path
        self.requests.append({"method": request.method, "path": path, "params": dict(request.url.params),
                              "headers": dict(request.headers), "json": parsed, "content": body})
        if self.answer is not None:
            return self.answer(request)
        if request.headers.get("authorization") != f"Bearer {self.api_key}":
            return self.error(401, "invalid_api_key", "Invalid API key.")
        fault = self._fault(request.method, path)
        if fault is not None and fault.hold:
            await asyncio.sleep(fault.hold)
        if fault is not None and fault.only_holds:
            fault = None
        if fault is not None and not fault.after_handling:
            if fault.status is None:
                raise httpx2.ConnectError("injected: connection refused", request=request)
            return self.error(fault.status, fault.code, fault.message, fault.param, fault.retry_after)
        response = await self._route(request, path, parsed, body)
        if fault is not None and fault.after_handling:
            raise httpx2.ReadError("injected: connection reset after the server acted", request=request)
        return response

    async def _route(self, request: httpx2.Request, path: str, parsed: Any, body: bytes) -> httpx2.Response:
        parts = path.strip("/").split("/")
        m = request.method
        if parts == ["v1", "sandbox-templates"] and m == "GET":
            return httpx2.Response(200, json={"object": "list", "data": TEMPLATES})
        if parts[:2] == ["v1", "images"]:
            return self._images(request, parts)
        if parts[:2] != ["v1", "sandboxes"]:
            return self.error(404, "route_not_found", "No such route.")
        if len(parts) == 2:
            if m == "POST":
                return self._create(request, parsed)
            if m == "GET":
                return self._list(request)
        sbx = self.sandboxes.get(parts[2]) if len(parts) > 2 else None
        if sbx is None:
            return self.error(404, "sandbox_not_found", "No such sandbox.")
        if len(parts) == 3:
            if m == "GET":
                if sbx.state == "starting":
                    if self.stop_while_starting:
                        sbx.state, sbx.end_reason = "stopped", "failed"
                    elif sbx.starting_polls > 0:
                        sbx.starting_polls -= 1
                    else:
                        sbx.state = self.starts_as
                return httpx2.Response(200, json=sbx.api())
            if m == "DELETE":
                if sbx.state != "stopped":
                    sbx.state, sbx.end_reason = "stopped", "deleted"
                return httpx2.Response(200, json=sbx.api())
            if m == "PATCH":
                return self._update(sbx, parsed or {})
        if len(parts) == 4 and parts[3] == "snapshot" and m == "POST":
            return self._snapshot(request, sbx, parsed)
        if len(parts) == 4 and parts[3] == "resume" and m == "POST":
            return self._resume(sbx, parsed or {})
        if len(parts) == 4 and parts[3] == "pause" and m == "POST":
            return self._pause(sbx)
        if len(parts) == 4 and parts[3] == "timeout" and m == "POST":
            if sbx.state == "paused":
                return self.error(409, "sandbox_paused", "The sandbox is paused. Resume it first.")
            sbx.expires_at = int(time.time()) + (parsed or {})["timeout_s"]
            return httpx2.Response(200, json=sbx.api())
        if sbx.state == "paused":
            return self.error(409, "sandbox_paused", "The sandbox is paused. Resume it first.")
        if sbx.state == "starting":
            await asyncio.sleep(self.start_wait)  # calls made to a starting sandbox wait for it to run
            sbx.state = "running"
        if sbx.state != "running":
            return self.error(409, "sandbox_not_running", "The sandbox is stopped.")
        if parts[3] == "commands":
            return self._commands(request, sbx, parts[4:], parsed, body)
        if parts[3] == "terminals":
            return self._terminals(request, sbx, parts[4:], parsed)
        if parts[3] == "files":
            return self._files(request, sbx, parts[4:], body, parsed)
        return self.error(404, "route_not_found", "No such route.")

    def _create(self, request: httpx2.Request, parsed: Any) -> httpx2.Response:
        body = parsed or {}
        allowed = {"template", "image", "cpu", "memory_mb", "timeout_s", "env", "metadata", "network"}
        for k in body:
            if k not in allowed:
                return self.error(400, "invalid_parameter", f"Unknown field `{k}`.", param=k)
        if body.get("template", "base") != "base":
            return self.error(400, "unknown_template", "No such template.", param="template")
        key = request.headers.get("idempotency-key")
        if key and key in self.idempotency:
            sbx = self.sandboxes[self.idempotency[key]]
            return httpx2.Response(201 if sbx.state != "starting" else 202, json=sbx.api())
        image = self.images.get(body["image"]) if "image" in body else None
        if "image" in body and image is None:
            return self.error(404, "image_not_found", "No such image.", param="image")
        if image is not None and image.state != "ready":
            return self.error(409, "image_not_ready", f"The image is {image.state}, not ready.", param="image")
        if image is not None:  # the image's template and size, unless the create names a size
            body = {"template": image.template, "cpu": image.cpu, "memory_mb": image.memory_mb, **body}
        sbx = FakeSandbox(id=new_id("sbx_"), body=body)
        if image is not None:
            sbx.files, sbx.dirs = dict(image.files), set(image.dirs)
        if self.start_mode == "starting":
            sbx.state, sbx.starting_polls = "starting", self.starting_polls
        self.sandboxes[sbx.id] = sbx
        if key:
            self.idempotency[key] = sbx.id
        return httpx2.Response(201 if sbx.state == "running" else 202, json=sbx.api())

    def _list(self, request: httpx2.Request) -> httpx2.Response:
        params = request.url.params
        meta = {k[len("metadata["):-1]: v for k, v in params.items() if k.startswith("metadata[")}
        states = params["state"].split(",") if "state" in params else ["starting", "running", "paused"]
        limit = int(params.get("limit", 20))
        if not 1 <= limit <= 100:
            return self.error(400, "invalid_parameter", "`limit` is 1 to 100.", param="limit")
        rows = [s for s in reversed(list(self.sandboxes.values())) if s.state in states
                and all(s.body.get("metadata", {}).get(k) == v for k, v in meta.items())]
        if "after" in params:
            rows = rows[[s.id for s in rows].index(params["after"]) + 1:]
        page = rows[:limit]
        has_more = len(rows) > limit
        return httpx2.Response(200, json={"object": "list", "data": [s.api() for s in page], "has_more": has_more,
                                          "next_cursor": page[-1].id if has_more else None})

    def _snapshot(self, request: httpx2.Request, sbx: FakeSandbox, parsed: Any) -> httpx2.Response:
        if sbx.state in ("paused", "stopped"):
            return self.error(409, "sandbox_not_running", f"A {sbx.state} sandbox cannot be saved.")
        if sbx.state == "starting":
            sbx.state = "running"  # calls made to a starting sandbox wait for it to run
        body = parsed or {}
        for k in body:
            if k != "metadata":
                return self.error(400, "invalid_parameter", f"Unknown field `{k}`.", param=k)
        key = request.headers.get("idempotency-key")
        if key and (sbx.id, key) in self.image_keys:
            first, image = self.image_keys[(sbx.id, key)]
            if first != body:
                return self.error(409, "idempotency_key_reused", "This key was used with another body.")
            return httpx2.Response(202, json=image.api())
        if any(i.sandbox_id == sbx.id and i.state == "creating" for i in self.images.values()):
            return self.error(409, "snapshot_in_progress", "This sandbox is being saved already.")
        if sum(i.state in ("creating", "ready") for i in self.images.values()) >= self.image_limit:
            return self.error(429, "image_limit", f"A workspace holds at most {self.image_limit} images.")
        image = self.add_image(sbx, state="creating", metadata=body.get("metadata"))
        image.polls_left, image.settles_as = self.image_polls, self.image_settles_as
        image.settle_error = self.image_error
        if key:
            self.image_keys[(sbx.id, key)] = (body, image)
        return httpx2.Response(202, json=image.api())

    def _images(self, request: httpx2.Request, parts: list[str]) -> httpx2.Response:
        m = request.method
        if len(parts) == 2 and m == "GET":
            params = request.url.params
            states = params["state"].split(",") if "state" in params else ["creating", "ready", "failed"]
            limit = int(params.get("limit", 20))
            if not 1 <= limit <= 100:
                return self.error(400, "invalid_parameter", "`limit` is 1 to 100.", param="limit")
            rows = [i for i in reversed(list(self.images.values())) if i.state in states]
            if "after" in params:
                rows = rows[[i.id for i in rows].index(params["after"]) + 1:]
            page = rows[:limit]
            has_more = len(rows) > limit
            return httpx2.Response(200, json={"object": "list", "data": [i.api() for i in page], "has_more": has_more,
                                              "next_cursor": page[-1].id if has_more else None})
        if len(parts) != 3 or m not in ("GET", "DELETE"):
            return self.error(404, "route_not_found", "No such route.")
        image = self.images.get(parts[2])
        if image is None:
            return self.error(404, "image_not_found", "No such image.")
        if m == "GET":
            if image.state == "creating":
                if image.polls_left > 0:
                    image.polls_left -= 1
                else:
                    image.settle()
            return httpx2.Response(200, json=image.api())
        image.state = "deleted"  # the answer is the last time the image shows; after it, the image is a 404
        del self.images[image.id]
        return httpx2.Response(200, json=image.api())

    def _update(self, sbx: FakeSandbox, body: dict[str, Any]) -> httpx2.Response:
        for k in body:
            if k not in ("network", "ports"):
                return self.error(400, "invalid_parameter", f"Unknown field `{k}`.", param=k)
        if not body:
            return self.error(400, "invalid_parameter", "Send `network` or `ports`.")
        if "network" in body:
            sbx.network = body["network"]
        if "ports" in body:
            sbx.ports = [{"port": p["port"], "public": bool(p.get("public", False)),
                          "url": f"https://{p['port']}-{sbx.id[len('sbx_'):]}.preview.test"} for p in body["ports"]]
            sbx.port_token = sbx.port_token or new_id("") + new_id("")
        return httpx2.Response(200, json=sbx.api())

    def _pause(self, sbx: FakeSandbox) -> httpx2.Response:
        if sbx.state == "stopped":
            return self.error(409, "sandbox_not_running", "The sandbox is stopped.")
        if sbx.state != "paused":
            sbx.state, sbx.paused_at = "paused", int(time.time())
        return httpx2.Response(200, json=sbx.api())

    def _resume(self, sbx: FakeSandbox, body: dict[str, Any]) -> httpx2.Response:
        if sbx.state == "stopped":
            return self.error(409, "sandbox_not_running", "The sandbox is stopped.")
        if "timeout_s" in body:
            sbx.expires_at = int(time.time()) + body["timeout_s"]
        if sbx.state == "paused":
            sbx.paused_at = None
            if self.resume_mode == "starting":
                sbx.state, sbx.starting_polls = "starting", self.starting_polls
                return httpx2.Response(202, json=sbx.api())
            sbx.state = "running"
        return httpx2.Response(200, json=sbx.api())

    # ------------------------------------------------------------------------------------------------- commands

    def _commands(self, request: httpx2.Request, sbx: FakeSandbox, rest: list[str], parsed: Any, raw: bytes
                  ) -> httpx2.Response:
        if not rest and request.method == "GET":
            data = [c.api(sbx.id) for c in reversed(list(sbx.commands.values()))]
            return httpx2.Response(200, json={"object": "list", "data": data})
        if not rest and request.method == "POST":
            return self._run(request, sbx, parsed or {})
        cmd = sbx.commands.get(rest[0]) if rest else None
        if cmd is None:
            return self.error(404, "command_not_found", "No such command.")
        last = request.headers.get("last-event-id")
        if len(rest) == 2 and rest[1] == "events" and request.method == "GET":
            return self._sse(request, cmd, after=int(last) if last else 0)
        if len(rest) == 1 and request.method == "GET":
            return httpx2.Response(200, json=cmd.api(sbx.id))
        if len(rest) == 1 and request.method == "DELETE":
            if not cmd.exited:
                cmd.killed = True
                if cmd.task is not None:
                    cmd.task.cancel()
                cmd.finish(None, 9)
            return httpx2.Response(200, json=cmd.api(sbx.id))
        if len(rest) == 2 and rest[1] == "signal" and request.method == "POST":
            sig = (parsed or {}).get("signal")
            cmd.signals.append(sig)
            if sig in ("SIGTERM", "TERM", 15):
                cmd.finish(None, 15)
            return httpx2.Response(200, json=cmd.api(sbx.id))
        if rest[1:] == ["stdin"] and request.method == "POST":
            if not cmd.stdin_open:
                return self.error(409, "stdin_not_open", "This command's stdin is not open.")
            cmd.stdin += raw
            if cmd.echo_stdin:
                cmd.emit("stdout", raw)
            return httpx2.Response(204)
        if rest[1:] == ["stdin", "close"] and request.method == "POST":
            cmd.stdin_open = False
            if cmd.echo_stdin:
                cmd.finish(0)
            return httpx2.Response(204)
        return self.error(404, "route_not_found", "No such route.")

    def _run(self, request: httpx2.Request, sbx: FakeSandbox, body: dict[str, Any]) -> httpx2.Response:
        allowed = {"command", "argv", "cwd", "env", "user", "timeout_s", "stdin", "background"}
        for k in body:
            if k not in allowed:
                return self.error(400, "invalid_parameter", f"Unknown field `{k}`.", param=k)
        if ("command" in body) == ("argv" in body):
            return self.error(400, "invalid_parameter", "Exactly one of command and argv.", param="argv")
        if body.get("user", "user") not in ("user", "root"):
            return self.error(400, "invalid_parameter", "user is `user` or `root`.", param="user")
        if "cwd" in body and posixpath.normpath(body["cwd"]) not in sbx.dirs:
            return self.error(400, "invalid_parameter", "The cwd is missing.", param="cwd")
        key = request.headers.get("idempotency-key")
        last = request.headers.get("last-event-id")
        if key and key in sbx.command_keys:
            same_body, cid = sbx.command_keys[key]
            if same_body != json.dumps(body, sort_keys=True):
                return self.error(409, "idempotency_key_reused", "Another body.", param="Idempotency-Key")
            cmd = sbx.commands[cid]
            if body.get("background"):
                return httpx2.Response(201, json=cmd.api(sbx.id))
            return self._sse(request, cmd, after=int(last) if last else 0)
        argv = body["argv"] if "argv" in body else ["bash", "-lc", body["command"]]
        cmd = FakeCommand(id=new_id("cmd_"), argv=argv, body=body, stdin_open=bool(body.get("stdin")))
        sbx.commands[cmd.id] = cmd
        if key:
            sbx.command_keys[key] = (json.dumps(body, sort_keys=True), cmd.id)
        cmd.add("started", {"command_id": cmd.id, "pid": 40 + len(sbx.commands)})
        for name, data in self.extra_events:
            cmd.events.append((len(cmd.events) + 1, name, data))  # type: ignore[arg-type]
        result: CmdResult | None = None
        for h in self.handlers:
            result = h(sbx, cmd)
            if result is not None:
                break
        if result is None:
            result = default_shell(sbx, cmd)
        cmd.echo_stdin = result.echo_stdin
        if result.steps is not None:
            cmd.task = asyncio.ensure_future(self._run_steps(cmd, result))
        else:
            cmd.emit("stdout", result.stdout)
            cmd.emit("stderr", result.stderr)
            if not result.hang:
                cmd.finish(result.exit_code, result.signal, result.oom_killed)
        if body.get("background"):
            return httpx2.Response(201, json=cmd.api(sbx.id))
        return self._sse(request, cmd, after=0)

    async def _run_steps(self, cmd: FakeCommand, result: CmdResult) -> None:
        for delay, stream, data in result.steps or []:
            await asyncio.sleep(delay)
            cmd.emit(stream, data)
        if not result.hang:
            cmd.finish(result.exit_code, result.signal, result.oom_killed)

    def _sse(self, request: httpx2.Request, cmd: FakeCommand, after: int) -> httpx2.Response:
        drop = self.stream_drops.pop(0) if self.stream_drops else None
        error_event = self.error_events.pop(0) if self.error_events else None
        headers = {"content-type": "text/event-stream"}
        if self.send_command_id_header:
            headers["keln-command-id"] = cmd.id
        extensions = request.extensions
        return httpx2.Response(200, headers=headers, stream=_SSEStream(self, cmd, after, drop, error_event, extensions))

    # ------------------------------------------------------------------------------------------------- terminals

    def _terminals(self, request: httpx2.Request, sbx: FakeSandbox, rest: list[str], parsed: Any) -> httpx2.Response:
        if not rest and request.method == "GET":
            data = [t.api(sbx.id) for t in sbx.terminals.values()]
            return httpx2.Response(200, json={"object": "list", "data": data})
        if not rest and request.method == "POST":
            body = parsed or {}
            for k in body:
                if k not in ("command", "argv", "cwd", "env", "cols", "rows"):
                    return self.error(400, "invalid_parameter", f"Unknown field `{k}`.", param=k)
            if "cwd" in body and posixpath.normpath(body["cwd"]) not in sbx.dirs:
                return self.error(400, "invalid_parameter", "The cwd is missing.", param="cwd")
            argv = body.get("argv") or (["bash", "-lc", body["command"]] if "command" in body else ["bash", "-l"])
            term = FakeTerminal(id=new_id("term_"), body=body, argv=argv, cols=body.get("cols", 80),
                                rows=body.get("rows", 24), send_exit_frame=self.exit_frames)
            sbx.terminals[term.id] = term
            term.task = asyncio.ensure_future(self._run_terminal(term))
            return httpx2.Response(201, json=term.api(sbx.id))
        term = sbx.terminals.get(rest[0]) if rest else None
        if term is None:
            return self.error(404, "terminal_not_found", "No such terminal.")
        if len(rest) == 1 and request.method == "GET":
            return httpx2.Response(200, json=term.api(sbx.id))
        if len(rest) == 1 and request.method == "DELETE":
            if term.state == "running":
                term.killed = True
                if term.task is not None:
                    term.task.cancel()
                asyncio.ensure_future(term.exit(None))
                term.state = "exited"
            return httpx2.Response(200, json=term.api(sbx.id))
        if rest[1:] == ["resize"] and request.method == "POST":
            term.cols, term.rows = parsed["cols"], parsed["rows"]
            return httpx2.Response(200, json=term.api(sbx.id))
        return self.error(404, "route_not_found", "No such route.")

    async def _run_terminal(self, term: FakeTerminal) -> None:
        await term.exit(await self.terminal_program(term))

    async def _ws_process_request(self, connection: ServerConnection, request: Request) -> Response | None:
        def refuse(status: int, code: str, message: str = "Refused by the fake.") -> Response:
            body = json.dumps(self.error_body(status, code, message)).encode()
            reason = {401: "Unauthorized", 404: "Not Found", 409: "Conflict", 429: "Too Many Requests",
                      503: "Service Unavailable"}.get(status, "Error")
            headers = [("Content-Type", "application/json"), ("Content-Length", str(len(body)))]
            return Response(status, reason, Headers([*headers, *self.ws_refusal_headers]), body)

        self.ws_attaches.append({"path": request.path, "headers": dict(request.headers.raw_items())})
        if self.ws_delay:
            await asyncio.sleep(self.ws_delay)
        if request.headers.get("Authorization") != f"Bearer {self.api_key}":
            return refuse(401, "invalid_api_key", "Invalid API key.")
        if self.ws_refusals:
            status, code = self.ws_refusals.pop(0)
            return refuse(status, code)
        if self._socket_terminal(request.path) is None:
            return refuse(404, "terminal_not_found", "No such terminal.")
        return None

    def _socket_terminal(self, path: str) -> FakeTerminal | None:
        parts = path.split("?")[0].strip("/").split("/")
        if len(parts) != 6 or parts[:2] != ["v1", "sandboxes"] or parts[3] != "terminals" or parts[5] != "ws":
            return None
        sbx = self.sandboxes.get(parts[2])
        return sbx.terminals.get(parts[4]) if sbx is not None else None

    async def _ws_handler(self, ws: ServerConnection) -> None:
        term = self._socket_terminal(ws.request.path)
        assert term is not None
        first = not term.attached_once
        term.attached_once = True
        if first:
            for data in term.held:
                await ws.send(b"\x00" + data)
            term.held.clear()
        if term.state != "running":
            if term.exit_code is not None and term.send_exit_frame:
                await ws.send(b"\x03" + int(term.exit_code).to_bytes(4, "big", signed=True))
            await ws.close(1000, f"exit:{term.exit_code}" if term.exit_code is not None else "session terminated")
            return
        if self.ws_drop_after_frames:
            term.drops[id(ws)] = self.ws_drop_after_frames.pop(0)
        term.sockets.add(ws)
        try:
            async for msg in ws:
                if isinstance(msg, str) or not msg:
                    continue  # text frames are not part of the protocol
                if msg[0] == 0x00:
                    term.inputs.append(bytes(msg[1:]))
                    await term.input.put(bytes(msg[1:]))
                elif msg[0] == 0x01 and len(msg) >= 5:
                    term.cols, term.rows = int.from_bytes(msg[1:3], "big"), int.from_bytes(msg[3:5], "big")
        except Exception:
            pass
        finally:
            term.sockets.discard(ws)
            term.drops.pop(id(ws), None)  # Python reuses a freed object's id: the next socket must not inherit this

    # ------------------------------------------------------------------------------------------------- files

    @staticmethod
    def _stat(sbx: FakeSandbox, path: str) -> dict[str, Any] | None:
        if path in sbx.dirs:
            return {"object": "file_stat", "path": path, "type": "dir", "size": None, "modified_at": 0}
        if path in sbx.files:
            return {"object": "file_stat", "path": path, "type": "file", "size": len(sbx.files[path]),
                    "modified_at": 0}
        return None

    def _files(self, request: httpx2.Request, sbx: FakeSandbox, rest: list[str], body: bytes, parsed: Any
               ) -> httpx2.Response:
        if rest == ["mkdir"] and request.method == "POST":
            path = (parsed or {}).get("path")
            if not isinstance(path, str) or not path.startswith("/"):
                return self.error(400, "invalid_path", "`path` must be absolute.", param="path")
            path = posixpath.normpath(path)
            probe = path
            while probe != "/":
                if probe in sbx.files:
                    return self.error(409, "not_a_directory", "A file is in the way of this path.", param="path")
                probe = posixpath.dirname(probe)
            sbx.mkdir(path)
            return httpx2.Response(200, json=self._stat(sbx, path))
        if rest == ["move"] and request.method == "POST":
            src, dst = parsed["from"], parsed["to"]
            if src not in sbx.files:
                return self.error(404, "file_not_found", "No such file.", param="from")
            if dst in sbx.files and not parsed.get("overwrite"):
                return self.error(409, "path_exists", "Something is already there.", param="to")
            sbx.files[dst] = sbx.files.pop(src)
            return httpx2.Response(200, json=self._stat(sbx, dst))
        path = request.url.params.get("path")
        if not path or not path.startswith("/"):
            return self.error(400, "invalid_path", "File paths must be absolute.", param="path")
        path = posixpath.normpath(path)
        if rest == ["stat"] and request.method == "GET":
            st = self._stat(sbx, path)
            return httpx2.Response(200, json=st) if st else self.error(404, "file_not_found", "No such file.",
                                                                      param="path")
        if rest == ["list"]:
            if path not in sbx.dirs:
                return self.error(404, "file_not_found", "No such file.", param="path")
            pre = path.rstrip("/") + "/"
            entries = [{"name": d[len(pre):], "path": d, "type": "dir", "size": None, "modified_at": 0}
                       for d in sorted(sbx.dirs) if d.startswith(pre) and "/" not in d[len(pre):]]
            entries += [{"name": f[len(pre):], "path": f, "type": "file", "size": len(sbx.files[f]), "modified_at": 0}
                        for f in sorted(sbx.files) if f.startswith(pre) and "/" not in f[len(pre):]]
            return httpx2.Response(200, json={"object": "list", "path": path, "data": entries})
        if rest:
            return self.error(404, "route_not_found", "No such route.")
        if request.method == "GET":
            if path in sbx.dirs:
                return self.error(409, "is_a_directory", "The path is a directory.", param="path")
            if path not in sbx.files:
                return self.error(404, "file_not_found", "No such file.", param="path")
            return httpx2.Response(200, headers={"content-type": "application/octet-stream"},
                                   content=sbx.files[path])
        if request.method == "PUT":
            if path in sbx.dirs:
                return self.error(409, "is_a_directory", "The path is a directory.", param="path")
            sbx.put(path, body)
            return httpx2.Response(200, json={"object": "file", "path": path, "size": len(body)})
        if request.method == "DELETE":
            if path not in sbx.files:
                return self.error(404, "file_not_found", "No such file.", param="path")
            del sbx.files[path]
            return httpx2.Response(204)
        return self.error(404, "route_not_found", "No such route.")


class FakeTransport(httpx2.BaseTransport, httpx2.AsyncBaseTransport):
    """The fake as an injected transport, for either client. It keeps the read timeout, as a real connection would."""

    def __init__(self, fake: FakeKeln) -> None:
        self.fake = fake

    def handle_request(self, request: httpx2.Request) -> httpx2.Response:
        request.read()
        future = self.fake.submit(request)
        try:
            return future.result(request.extensions.get("timeout", {}).get("read"))
        except concurrent.futures.TimeoutError:
            future.cancel()
            raise httpx2.ReadTimeout("injected: no answer within the read timeout", request=request) from None

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        await request.aread()
        future = asyncio.wrap_future(self.fake.submit(request))
        try:
            return await asyncio.wait_for(future, request.extensions.get("timeout", {}).get("read"))
        except TimeoutError:
            raise httpx2.ReadTimeout("injected: no answer within the read timeout", request=request) from None


class DripStream(httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """A body that never ends, a byte at a time, so no read ever times out."""

    def __init__(self, fake: FakeKeln) -> None:
        self.fake = fake

    def __iter__(self) -> Iterator[bytes]:
        while not self.fake.closed:
            time.sleep(0.002)
            yield b" "

    async def __aiter__(self):  # noqa: ANN204
        while not self.fake.closed:
            await asyncio.sleep(0.002)
            yield b" "


class _SSEStream(httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """A command's event stream. Its read timeout is the request's when the first read starts, as on a real
    connection, where the client may set the body's timeout once the headers have arrived."""

    def __init__(self, fake: FakeKeln, cmd: FakeCommand, after: int, drop: int | None,
                 error_event: tuple[int, dict[str, Any]] | None, extensions: dict[str, Any]) -> None:
        self.fake, self.cmd, self.after, self.drop, self.error_event = fake, cmd, after, drop, error_event
        self.extensions = extensions
        fake.opened_streams += 1

    @property
    def read_timeout(self) -> float | None:
        return self.extensions.get("timeout", {}).get("read")

    def close(self) -> None:
        self.fake.closed_streams += 1

    async def aclose(self) -> None:
        self.fake.closed_streams += 1

    def _frame(self, index: int) -> bytes:
        ev_id, name, data = self.cmd.events[index]
        text = data if isinstance(data, str) else json.dumps(data)
        return f"id: {ev_id}\nevent: {name}\ndata: {text}\n\n".encode()

    def _dropped(self, index: int) -> Iterator[bytes | None]:
        if self.fake.drop_mode == "error":
            raise httpx2.RemoteProtocolError("injected: peer closed connection mid-stream")
        if self.fake.drop_mode == "cut" and index < len(self.cmd.events):
            frame = self._frame(index)
            yield frame[:len(frame) // 2]
        while self.fake.drop_mode == "silent" and not self.fake.closed:
            yield None

    def _steps(self) -> Iterator[bytes | None]:
        """What the stream does next: bytes to send, or None for a moment with nothing to send."""
        sent, index = 0, self.after
        if self.fake.pings:
            yield b": ping\n\n"
        while not self.fake.closed:
            while index < len(self.cmd.events):
                if self.drop is not None and sent >= self.drop:
                    yield from self._dropped(index)
                    return
                if self.error_event is not None and sent >= self.error_event[0]:
                    yield f"event: error\ndata: {json.dumps({'error': self.error_event[1]})}\n\n".encode()
                    return
                yield self._frame(index)
                index += 1
                sent += 1
            if self.cmd.exited:
                return
            if self.drop is not None and sent >= self.drop:
                yield from self._dropped(index)
                return
            yield None

    def __iter__(self) -> Iterator[bytes]:
        read_timeout = self.read_timeout
        quiet_since = time.monotonic()
        for chunk in self._steps():
            if chunk is not None:
                quiet_since = time.monotonic()
                yield chunk
            elif read_timeout is not None and time.monotonic() - quiet_since >= read_timeout:
                raise httpx2.ReadTimeout("injected: no byte within the read timeout")
            else:
                time.sleep(0.002)

    async def __aiter__(self):  # noqa: ANN204
        read_timeout = self.read_timeout
        quiet_since = time.monotonic()
        for chunk in self._steps():
            if chunk is not None:
                quiet_since = time.monotonic()
                yield chunk
            elif read_timeout is not None and time.monotonic() - quiet_since >= read_timeout:
                raise httpx2.ReadTimeout("injected: no byte within the read timeout")
            else:
                await asyncio.sleep(0.002)


class _BridgeServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 256
    fake: FakeKeln

    def handle_error(self, request: Any, client_address: Any) -> None:
        pass  # a client hanging up mid-request is what the tests do


class _Bridge(http.server.BaseHTTPRequestHandler):
    """The fake on a real socket: requests in, chunked answers out, and an abrupt close for a transport failure."""

    protocol_version = "HTTP/1.1"
    # TCP_NODELAY: an answer goes out in several small writes (headers, chunks, the last chunk). On Linux, Nagle's
    # algorithm would hold each later write for the client's delayed ACK, about 40 ms.
    disable_nagle_algorithm = True

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        pass

    def _body(self) -> bytes:
        if "chunked" not in self.headers.get("transfer-encoding", ""):
            return self.rfile.read(int(self.headers.get("content-length") or 0))
        out = bytearray()
        while size := int(self.rfile.readline().split(b";")[0], 16):
            out += self.rfile.read(size)
            self.rfile.readline()
        self.rfile.readline()
        return bytes(out)

    def _abort(self) -> None:
        self.close_connection = True
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def _serve(self) -> None:
        request = httpx2.Request(self.command, f"http://fake{self.path}", headers=list(self.headers.items()),
                                 content=self._body())
        fake: FakeKeln = self.server.fake
        try:
            response = fake.submit(request).result()
            self.send_response(response.status_code)
            for name, value in response.headers.multi_items():
                if name.lower() not in ("content-length", "transfer-encoding"):
                    self.send_header(name, value)
            if response.status_code == 204:
                self.end_headers()
                return
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            for chunk in response.iter_bytes():
                self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
        except (httpx2.TransportError, OSError):
            self._abort()

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _serve  # noqa: N815
