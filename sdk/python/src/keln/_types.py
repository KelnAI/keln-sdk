"""The shapes of Keln's own request fields, for `keln.chat.completions.create` and `keln.responses.create`."""

from __future__ import annotations

from typing import Any, Literal, TypedDict

ReasoningEffort = Literal["none", "low", "medium", "high", "xhigh", "max"]
"""How deeply the model thinks. With `none`, the model answers without thinking. The other values set how deeply it
thinks, and `xhigh` means the same as `max`. Without this field, a model that thinks uses its deepest setting.
`GET /v1/models` lists the levels each model supports in `reasoning.supported_efforts`."""

ServiceTier = Literal["lite", "standard", "auto", "default", "standard_only"]
"""The mode the call runs in: `lite` or `standard`. `default` and `standard_only` mean `standard`. `auto`, or no
value, uses the mode set on the API key."""


class WebSearchFilters(TypedDict, total=False):
    """Keep results to `allowed_domains`, remove `blocked_domains`, or both. They apply to the pages the model reads
    too."""

    allowed_domains: list[str]
    blocked_domains: list[str]


class WebSearchOptions(TypedDict, total=False):
    """Web search on a chat completion. `{}` turns it on with the defaults. `max_uses` is the searches per turn, at
    most 10, the default. `fetch=False` lets the model search but read no pages. `include_sources=True` returns the
    sources the model used in `message.web_search_sources`. `search_context_size` and `user_location` are accepted and
    not applied."""

    max_uses: int
    filters: WebSearchFilters
    fetch: bool
    include_sources: bool
    search_context_size: str
    user_location: dict[str, Any]


class CodeExecutionOptions(TypedDict, total=False):
    """Code execution on a chat completion, turned on by a `code_interpreter` or `shell` tool in `tools`.
    `include_events=True` shows each run in `message.provider_specific_fields.keln_code_execution`, or in the deltas of
    a stream. `max_tool_calls` is the runs per response (default 20, at most 30), `timeout_ms` the milliseconds a run
    may take before it is stopped (default 120000, at most 300000), and `max_output_length` the bytes of each run's
    output the model gets (default 16384, at most 65536)."""

    include_events: bool
    max_tool_calls: int
    timeout_ms: int
    max_output_length: int


class Reasoning(TypedDict, total=False):
    """Thinking on a response: `effort` works as `reasoning_effort` does on a chat completion."""

    effort: ReasoningEffort
    summary: str | None
