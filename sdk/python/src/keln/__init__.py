"""The Keln SDK: inference, web and isolated Linux sandboxes, sync and async.

    from keln import Keln

    keln = Keln()
    completion = keln.chat.completions.create(
        model="moonshotai/kimi-k3.1-pro", messages=[{"role": "user", "content": "hi"}]
    )
    print(completion.choices[0].message.content)

    with keln.sandboxes.create(timeout_s=600) as sandbox:
        result = sandbox.commands.run("echo hi")
        print(result.stdout, result.exit_code)

`AsyncKeln` has the same methods as `Keln`, awaited. See README.md.
"""

from ._async.client import AsyncKeln
from ._async.commands import AsyncCommand
from ._async.images import AsyncSandboxImage
from ._async.sandboxes import AsyncSandbox
from ._async.streaming import AsyncStream
from ._async.terminals import AsyncTerminal, AsyncTerminalSocket
from ._errors import (
    AuthenticationError,
    BadRequestError,
    ConflictError,
    InternalServerError,
    KelnApiError,
    KelnConnectionError,
    KelnError,
    KelnTimeoutError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    UnprocessableEntityError,
)
from ._models import (
    CommandEvent,
    CommandResult,
    FileInfo,
    KelnObject,
    ModelList,
    RawResponse,
    SandboxTemplate,
    SpeechAudio,
    WebFetchResult,
    WebResult,
    WebSearchResult,
    WebUsage,
)
from ._sync.client import Keln
from ._sync.commands import Command
from ._sync.images import SandboxImage
from ._sync.sandboxes import Sandbox
from ._sync.streaming import Stream
from ._sync.terminals import Terminal, TerminalSocket
from ._types import (
    CodeExecutionOptions,
    Reasoning,
    ReasoningEffort,
    ServiceTier,
    WebSearchFilters,
    WebSearchOptions,
)
from ._version import __version__

__all__ = [
    "AsyncCommand",
    "AsyncKeln",
    "AsyncSandbox",
    "AsyncSandboxImage",
    "AsyncStream",
    "AsyncTerminal",
    "AsyncTerminalSocket",
    "AuthenticationError",
    "BadRequestError",
    "Command",
    "CommandEvent",
    "CodeExecutionOptions",
    "CommandResult",
    "ConflictError",
    "FileInfo",
    "InternalServerError",
    "Keln",
    "KelnApiError",
    "KelnConnectionError",
    "KelnError",
    "KelnObject",
    "KelnTimeoutError",
    "ModelList",
    "NotFoundError",
    "PermissionDeniedError",
    "RateLimitError",
    "RawResponse",
    "Reasoning",
    "ReasoningEffort",
    "Sandbox",
    "SandboxImage",
    "SandboxTemplate",
    "ServiceTier",
    "SpeechAudio",
    "Stream",
    "Terminal",
    "TerminalSocket",
    "UnprocessableEntityError",
    "WebFetchResult",
    "WebResult",
    "WebSearchFilters",
    "WebSearchOptions",
    "WebSearchResult",
    "WebUsage",
    "__version__",
]
