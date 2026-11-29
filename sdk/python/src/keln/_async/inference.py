"""Inference on api.keln.ai: chat completions, responses, embeddings, rerank, decisions, transcriptions, speech and
images, and the model list.

Each call takes the request's fields as arguments. Any other field of the request goes as a keyword argument and
reaches the API unchanged, as do `extra_body`, `extra_headers` and `extra_query`. `timeout` is the seconds the call may
take in all, retries and waits included.

A transport failure, a 408, 409, 429 or 5xx is tried again up to `max_retries` times (default 2), waiting what
`Retry-After` asks or 0.5 s doubling to 8 s. Each group of calls has `with_raw_response`: the same calls, each answering
a `RawResponse` with the HTTP headers.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from typing import Any, Literal, overload

from .._files import FileTypes, data_url, form_fields, is_file, multipart, to_upload
from .._models import KelnObject, ModelList, SpeechAudio, decode_base64_embeddings
from .._shared import request_id
from .._types import CodeExecutionOptions, Reasoning, ReasoningEffort, ServiceTier, WebSearchOptions
from .http import AsyncHttp, Timeout
from .raw import AsyncApiResource
from .streaming import AsyncStream

# The answer formats that come back as plain text; every other format is a JSON object.
TEXT_FORMATS = ("text", "srt", "vtt")

# An image an edit starts from: a file (bytes, a file object, a path, or a tuple (filename, content[, content type])), a
# link (an https link or a base64 data URL), or an `{"image_url": ...}` object.
ImageInput = FileTypes | str | Mapping[str, Any]


def _body(fields: dict[str, Any], params: dict[str, Any], extra_body: Mapping[str, Any] | None) -> dict[str, Any]:
    """The request body: the named fields that were set, every other keyword argument, then `extra_body` over all."""
    body = {k: v for k, v in fields.items() if v is not None}
    body.update(params)
    if extra_body:
        body.update(extra_body)
    return body


def _options(extra_headers: Mapping[str, str] | None, extra_query: Mapping[str, Any] | None) -> dict[str, Any]:
    return {
        "headers": dict(extra_headers) if extra_headers else None,
        "params": dict(extra_query) if extra_query else None,
    }


class AsyncCompletions(AsyncApiResource):
    """`keln.chat.completions`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: Iterable[Mapping[str, Any]],
        stream: Literal[False] = False,
        reasoning_effort: ReasoningEffort | None = None,
        service_tier: ServiceTier | None = None,
        web_search_options: WebSearchOptions | None = None,
        code_execution: CodeExecutionOptions | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: Iterable[Mapping[str, Any]],
        stream: Literal[True],
        reasoning_effort: ReasoningEffort | None = None,
        service_tier: ServiceTier | None = None,
        web_search_options: WebSearchOptions | None = None,
        code_execution: CodeExecutionOptions | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> AsyncStream: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: Iterable[Mapping[str, Any]],
        stream: bool,
        reasoning_effort: ReasoningEffort | None = None,
        service_tier: ServiceTier | None = None,
        web_search_options: WebSearchOptions | None = None,
        code_execution: CodeExecutionOptions | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | AsyncStream: ...

    async def create(
        self,
        *,
        model: str,
        messages: Iterable[Mapping[str, Any]],
        stream: bool = False,
        reasoning_effort: ReasoningEffort | None = None,
        service_tier: ServiceTier | None = None,
        web_search_options: WebSearchOptions | None = None,
        code_execution: CodeExecutionOptions | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | AsyncStream:
        """A chat completion, `POST /v1/chat/completions`. With `stream=True`, an `AsyncStream` of chunks: one
        that ends early with Keln's `stream_interrupted` chunk raises `KelnApiError` with that `code`.

        Keln's fields: `reasoning_effort` sets how deep the model thinks (`none` answers without thinking), and
        `service_tier` the mode, `lite` or `standard`. `web_search_options` turns web search on (`{}` with the
        defaults), and `code_execution` sets the limits of code execution, which a `code_interpreter` or `shell` tool in
        `tools` turns on. The answer's `usage` counts what they billed: `web_search_requests` and
        `code_execution_seconds`, inside `cost`."""
        fields = {
            "model": model,
            "messages": [dict(m) for m in messages],
            "reasoning_effort": reasoning_effort,
            "service_tier": service_tier,
            "web_search_options": None if web_search_options is None else dict(web_search_options),
            "code_execution": None if code_execution is None else dict(code_execution),
        }
        body = _body(fields, params, extra_body)
        if stream:
            body["stream"] = True
            return await self._http.api_stream(
                "chat completion",
                "/v1/chat/completions",
                json=body,
                timeout=timeout,
                **_options(extra_headers, extra_query),
            )
        return await self._http.api_json(
            "chat completion",
            "POST",
            "/v1/chat/completions",
            json=body,
            timeout=timeout,
            **_options(extra_headers, extra_query),
        )


class AsyncChat:
    """`keln.chat`."""

    def __init__(self, http: AsyncHttp) -> None:
        self.completions = AsyncCompletions(http)


class AsyncResponses(AsyncApiResource):
    """`keln.responses`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    @overload
    async def create(
        self,
        *,
        model: str,
        input: str | Sequence[Mapping[str, Any]] | None = None,
        stream: Literal[False] = False,
        reasoning: Reasoning | None = None,
        service_tier: ServiceTier | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        input: str | Sequence[Mapping[str, Any]] | None = None,
        stream: Literal[True],
        reasoning: Reasoning | None = None,
        service_tier: ServiceTier | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> AsyncStream: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        input: str | Sequence[Mapping[str, Any]] | None = None,
        stream: bool,
        reasoning: Reasoning | None = None,
        service_tier: ServiceTier | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | AsyncStream: ...

    async def create(
        self,
        *,
        model: str,
        input: str | Sequence[Mapping[str, Any]] | None = None,
        stream: bool = False,
        reasoning: Reasoning | None = None,
        service_tier: ServiceTier | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | AsyncStream:
        """A response, `POST /v1/responses`. With `stream=True`, an `AsyncStream` of the Responses events
        (`response.output_text.delta`, ..., `response.completed`). A failure after the stream started arrives as an
        `error` event and `response.failed`, which pass through to be read.

        `reasoning={"effort": ...}` works as `reasoning_effort` does on a chat completion, and `service_tier` sets the
        mode, `lite` or `standard`. The answer's `usage` counts `web_search_requests` and `code_execution_seconds` on a
        call that searched or ran code."""
        listed = input if isinstance(input, str) or input is None else [dict(i) for i in input]
        fields = {
            "model": model,
            "input": listed,
            "reasoning": None if reasoning is None else dict(reasoning),
            "service_tier": service_tier,
        }
        body = _body(fields, params, extra_body)
        if stream:
            body["stream"] = True
            return await self._http.api_stream(
                "response", "/v1/responses", json=body, timeout=timeout, **_options(extra_headers, extra_query)
            )
        return await self._http.api_json(
            "response", "POST", "/v1/responses", json=body, timeout=timeout, **_options(extra_headers, extra_query)
        )


class AsyncEmbeddings(AsyncApiResource):
    """`keln.embeddings`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def create(
        self,
        *,
        model: str,
        input: str | Sequence[str],
        dimensions: int | None = None,
        encoding_format: Literal["float", "base64"] | None = None,
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject:
        """Embeddings, `POST /v1/embeddings`. Without `encoding_format` the SDK asks for base64, a quarter of the
        bytes, and hands back floats; with one, the answer comes as the API sent it."""
        listed = input if isinstance(input, str) else list(input)
        fields = {"model": model, "input": listed, "user": user, "dimensions": dimensions}
        fields["encoding_format"] = encoding_format or "base64"
        body = _body(fields, params, extra_body)
        answer = await self._http.api_json(
            "embeddings", "POST", "/v1/embeddings", json=body, timeout=timeout, **_options(extra_headers, extra_query)
        )
        return decode_base64_embeddings(answer) if encoding_format is None else answer


class AsyncRerank(AsyncApiResource):
    """`keln.rerank`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def create(
        self,
        *,
        model: str,
        query: str,
        documents: Sequence[str | Mapping[str, str]],
        top_n: int | None = None,
        return_documents: bool | None = None,
        instruction: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject:
        """Documents ranked against `query`, `POST /v1/rerank`: `results` best first, each with its
        `index` in `documents` and its `relevance_score`, and the text too when `return_documents` is true.
        `instruction` says what "relevant" means for your task, on a model that takes one."""
        listed = [d if isinstance(d, str) else dict(d) for d in documents]
        fields = {
            "model": model,
            "query": query,
            "documents": listed,
            "top_n": top_n,
            "return_documents": return_documents,
            "instruction": instruction,
        }
        return await self._http.api_json(
            "rerank",
            "POST",
            "/v1/rerank",
            json=_body(fields, params, extra_body),
            timeout=timeout,
            **_options(extra_headers, extra_query),
        )


class AsyncDecisions(AsyncApiResource):
    """`keln.decisions`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def create(
        self,
        *,
        model: str,
        state: Any,
        questions: Mapping[str, Any],
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject:
        """Typed answers about one `state`, `POST /v1/decisions`: `questions` maps each
        name to its question (`type` `noul`, `choice` or `score`, with its `instructions`), and `answers` comes back
        under the same names."""
        fields = {"model": model, "state": state, "questions": dict(questions)}
        return await self._http.api_json(
            "decision",
            "POST",
            "/v1/decisions",
            json=_body(fields, params, extra_body),
            timeout=timeout,
            **_options(extra_headers, extra_query),
        )


class AsyncTranscriptions(AsyncApiResource):
    """`keln.audio.transcriptions`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    @overload
    async def create(
        self,
        *,
        file: FileTypes,
        model: str,
        response_format: Literal["text", "srt", "vtt"],
        chunking_strategy: Any = None,
        include: Sequence[str] | None = None,
        keywords: Sequence[str] | None = None,
        known_speaker_names: Sequence[str] | None = None,
        known_speaker_references: Sequence[str] | None = None,
        language: str | None = None,
        languages: Sequence[str] | None = None,
        prompt: str | None = None,
        temperature: float | None = None,
        timestamp_granularities: Sequence[Literal["word", "segment"]] | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> str: ...

    @overload
    async def create(
        self,
        *,
        file: FileTypes,
        model: str,
        response_format: Literal["json", "verbose_json", "diarized_json"] | None = None,
        chunking_strategy: Any = None,
        include: Sequence[str] | None = None,
        keywords: Sequence[str] | None = None,
        known_speaker_names: Sequence[str] | None = None,
        known_speaker_references: Sequence[str] | None = None,
        language: str | None = None,
        languages: Sequence[str] | None = None,
        prompt: str | None = None,
        temperature: float | None = None,
        timestamp_granularities: Sequence[Literal["word", "segment"]] | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject: ...

    @overload
    async def create(
        self,
        *,
        file: FileTypes,
        model: str,
        response_format: str | None = None,
        chunking_strategy: Any = None,
        include: Sequence[str] | None = None,
        keywords: Sequence[str] | None = None,
        known_speaker_names: Sequence[str] | None = None,
        known_speaker_references: Sequence[str] | None = None,
        language: str | None = None,
        languages: Sequence[str] | None = None,
        prompt: str | None = None,
        temperature: float | None = None,
        timestamp_granularities: Sequence[Literal["word", "segment"]] | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | str: ...

    async def create(
        self,
        *,
        file: FileTypes,
        model: str,
        response_format: str | None = None,
        chunking_strategy: Any = None,
        include: Sequence[str] | None = None,
        keywords: Sequence[str] | None = None,
        known_speaker_names: Sequence[str] | None = None,
        known_speaker_references: Sequence[str] | None = None,
        language: str | None = None,
        languages: Sequence[str] | None = None,
        prompt: str | None = None,
        temperature: float | None = None,
        timestamp_granularities: Sequence[Literal["word", "segment"]] | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | str:
        """Audio to text, `POST /v1/audio/transcriptions`, sent as a multipart form: the audio in `file`, lists as
        repeated `name[]` fields. `file` is bytes, a file object, a path, or a tuple
        (filename, content[, content type]). `text`, `srt` and `vtt` answers come back as a string, every other format
        as an object with `text` and `usage` (`seconds`, `cost`). Other fields go as keyword arguments: `diarize=True`
        puts speakers on a `verbose_json` answer, and `keyterms=[...]` adds spelling hints as `keywords` does."""
        fields = {
            "model": model,
            "chunking_strategy": chunking_strategy,
            "include": include,
            "keywords": keywords,
            "known_speaker_names": known_speaker_names,
            "known_speaker_references": known_speaker_references,
            "language": language,
            "languages": languages,
            "prompt": prompt,
            "response_format": response_format,
            "temperature": temperature,
            "timestamp_granularities": timestamp_granularities,
        }
        raw, headers = await self._http.api_form(
            "transcription",
            "/v1/audio/transcriptions",
            form=multipart(form_fields(_body(fields, params, extra_body)), [("file", to_upload(file))]),
            timeout=timeout,
            **_options(extra_headers, extra_query),
        )
        if response_format in TEXT_FORMATS:
            return raw.decode("utf-8", errors="replace")
        return self._http.api_object("transcription", raw, headers)


class AsyncSpeech(AsyncApiResource):
    """`keln.audio.speech`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def create(
        self,
        *,
        model: str,
        input: str | Sequence[Mapping[str, Any]],
        voice: str | None = None,
        instructions: str | None = None,
        response_format: Literal["mp3", "opus", "flac", "wav", "pcm"] | None = None,
        speed: float | None = None,
        stream_format: Literal["audio"] | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> SpeechAudio:
        """Text to audio, `POST /v1/audio/speech`. `input` is the text, or a list of turns for a conversation
        (`{"text", "voice", "instructions"}`, at most two voices). `voice` is one of the model's own voices, which
        `GET /v1/models` lists as `supported_voices`. The answer is the audio (MP3 unless `response_format` says
        otherwise) with its usage and cost, read from the answer's headers."""
        fields = {
            "model": model,
            "input": input,
            "voice": voice,
            "instructions": instructions,
            "response_format": response_format,
            "speed": speed,
            "stream_format": stream_format,
        }
        raw, headers = await self._http.api_bytes(
            "speech",
            "/v1/audio/speech",
            json=_body(fields, params, extra_body),
            timeout=timeout,
            **_options(extra_headers, extra_query),
        )
        return SpeechAudio(raw, headers, request_id(headers))


class AsyncAudio:
    """`keln.audio`."""

    def __init__(self, http: AsyncHttp) -> None:
        self.transcriptions = AsyncTranscriptions(http)
        self.speech = AsyncSpeech(http)


def _image_entry(value: Any) -> Any:
    """One image in the JSON form of an edit: a file as a base64 data URL, an `{"image_url": ...}` object as a dict, a
    link as it is."""
    if is_file(value):
        return data_url(to_upload(value))
    if isinstance(value, Mapping):
        return dict(value)
    return value


class AsyncImages(AsyncApiResource):
    """`keln.images`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    @overload
    async def generate(
        self,
        *,
        model: str,
        prompt: str,
        aspect_ratio: str | None = None,
        background: Literal["transparent", "opaque", "auto"] | None = None,
        complexity: Literal["low", "medium", "high"] | None = None,
        frame_count: int | None = None,
        frame_duration_ms: int | None = None,
        moderation: Literal["low", "auto"] | None = None,
        n: int | None = None,
        output_compression: int | None = None,
        output_format: Literal["png", "jpeg", "webp", "gif", "svg"] | None = None,
        partial_images: int | None = None,
        quality: Literal["low", "medium", "high", "xhigh", "max", "auto", "standard", "hd"] | None = None,
        resolution: str | None = None,
        response_format: Literal["url", "b64_json"] | None = None,
        safety_identifier: str | None = None,
        size: str | None = None,
        stream: Literal[False] = False,
        style: Literal["vivid", "natural"] | None = None,
        svg: Mapping[str, Any] | None = None,
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject: ...

    @overload
    async def generate(
        self,
        *,
        model: str,
        prompt: str,
        aspect_ratio: str | None = None,
        background: Literal["transparent", "opaque", "auto"] | None = None,
        complexity: Literal["low", "medium", "high"] | None = None,
        frame_count: int | None = None,
        frame_duration_ms: int | None = None,
        moderation: Literal["low", "auto"] | None = None,
        n: int | None = None,
        output_compression: int | None = None,
        output_format: Literal["png", "jpeg", "webp", "gif", "svg"] | None = None,
        partial_images: int | None = None,
        quality: Literal["low", "medium", "high", "xhigh", "max", "auto", "standard", "hd"] | None = None,
        resolution: str | None = None,
        response_format: Literal["url", "b64_json"] | None = None,
        safety_identifier: str | None = None,
        size: str | None = None,
        stream: Literal[True],
        style: Literal["vivid", "natural"] | None = None,
        svg: Mapping[str, Any] | None = None,
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> AsyncStream: ...

    @overload
    async def generate(
        self,
        *,
        model: str,
        prompt: str,
        aspect_ratio: str | None = None,
        background: Literal["transparent", "opaque", "auto"] | None = None,
        complexity: Literal["low", "medium", "high"] | None = None,
        frame_count: int | None = None,
        frame_duration_ms: int | None = None,
        moderation: Literal["low", "auto"] | None = None,
        n: int | None = None,
        output_compression: int | None = None,
        output_format: Literal["png", "jpeg", "webp", "gif", "svg"] | None = None,
        partial_images: int | None = None,
        quality: Literal["low", "medium", "high", "xhigh", "max", "auto", "standard", "hd"] | None = None,
        resolution: str | None = None,
        response_format: Literal["url", "b64_json"] | None = None,
        safety_identifier: str | None = None,
        size: str | None = None,
        stream: bool,
        style: Literal["vivid", "natural"] | None = None,
        svg: Mapping[str, Any] | None = None,
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | AsyncStream: ...

    async def generate(
        self,
        *,
        model: str,
        prompt: str,
        aspect_ratio: str | None = None,
        background: Literal["transparent", "opaque", "auto"] | None = None,
        complexity: Literal["low", "medium", "high"] | None = None,
        frame_count: int | None = None,
        frame_duration_ms: int | None = None,
        moderation: Literal["low", "auto"] | None = None,
        n: int | None = None,
        output_compression: int | None = None,
        output_format: Literal["png", "jpeg", "webp", "gif", "svg"] | None = None,
        partial_images: int | None = None,
        quality: Literal["low", "medium", "high", "xhigh", "max", "auto", "standard", "hd"] | None = None,
        resolution: str | None = None,
        response_format: Literal["url", "b64_json"] | None = None,
        safety_identifier: str | None = None,
        size: str | None = None,
        stream: bool = False,
        style: Literal["vivid", "natural"] | None = None,
        svg: Mapping[str, Any] | None = None,
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | AsyncStream:
        """A picture from a prompt, `POST /v1/images/generations`, with Keln's `aspect_ratio` and `resolution` beside
        the other fields. The picture is `data[0].b64_json`, base64, beside its `media_type`, the
        answer's `size` and `output_format`, and `usage` (tokens and `cost`). `size` is `WIDTHxHEIGHT` or a resolution
        such as `2K`; `GET /v1/models` lists each model's sizes in `supported_parameters`. With `stream=True`, an
        `AsyncStream` of one `image_generation.completed` event with the same fields. A request the model's filter
        blocks raises `BadRequestError` with the code `moderation_blocked`."""
        fields = {
            "model": model,
            "prompt": prompt,
            "background": background,
            "complexity": complexity,
            "frame_count": frame_count,
            "frame_duration_ms": frame_duration_ms,
            "moderation": moderation,
            "n": n,
            "output_compression": output_compression,
            "output_format": output_format,
            "partial_images": partial_images,
            "quality": quality,
            "response_format": response_format,
            "safety_identifier": safety_identifier,
            "size": size,
            "style": style,
            "svg": None if svg is None else dict(svg),
            "user": user,
            "aspect_ratio": aspect_ratio,
            "resolution": resolution,
        }
        body = _body(fields, params, extra_body)
        if stream:
            body["stream"] = True
            return await self._http.api_stream(
                "image generation",
                "/v1/images/generations",
                json=body,
                timeout=timeout,
                **_options(extra_headers, extra_query),
            )
        return await self._http.api_json(
            "image generation",
            "POST",
            "/v1/images/generations",
            json=body,
            timeout=timeout,
            **_options(extra_headers, extra_query),
        )

    @overload
    async def edit(
        self,
        *,
        model: str,
        image: ImageInput | list[ImageInput],
        prompt: str,
        aspect_ratio: str | None = None,
        background: Literal["transparent", "opaque", "auto"] | None = None,
        complexity: Literal["low", "medium", "high"] | None = None,
        frame_count: int | None = None,
        frame_duration_ms: int | None = None,
        input_fidelity: Literal["high", "low"] | None = None,
        markup: FileTypes | None = None,
        mask: FileTypes | None = None,
        n: int | None = None,
        output_compression: int | None = None,
        output_format: Literal["png", "jpeg", "webp", "gif"] | None = None,
        partial_images: int | None = None,
        quality: Literal["low", "medium", "high", "xhigh", "max", "auto", "standard"] | None = None,
        resolution: str | None = None,
        response_format: Literal["url", "b64_json"] | None = None,
        safety_identifier: str | None = None,
        size: str | None = None,
        stream: Literal[False] = False,
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject: ...

    @overload
    async def edit(
        self,
        *,
        model: str,
        image: ImageInput | list[ImageInput],
        prompt: str,
        aspect_ratio: str | None = None,
        background: Literal["transparent", "opaque", "auto"] | None = None,
        complexity: Literal["low", "medium", "high"] | None = None,
        frame_count: int | None = None,
        frame_duration_ms: int | None = None,
        input_fidelity: Literal["high", "low"] | None = None,
        markup: FileTypes | None = None,
        mask: FileTypes | None = None,
        n: int | None = None,
        output_compression: int | None = None,
        output_format: Literal["png", "jpeg", "webp", "gif"] | None = None,
        partial_images: int | None = None,
        quality: Literal["low", "medium", "high", "xhigh", "max", "auto", "standard"] | None = None,
        resolution: str | None = None,
        response_format: Literal["url", "b64_json"] | None = None,
        safety_identifier: str | None = None,
        size: str | None = None,
        stream: Literal[True],
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> AsyncStream: ...

    @overload
    async def edit(
        self,
        *,
        model: str,
        image: ImageInput | list[ImageInput],
        prompt: str,
        aspect_ratio: str | None = None,
        background: Literal["transparent", "opaque", "auto"] | None = None,
        complexity: Literal["low", "medium", "high"] | None = None,
        frame_count: int | None = None,
        frame_duration_ms: int | None = None,
        input_fidelity: Literal["high", "low"] | None = None,
        markup: FileTypes | None = None,
        mask: FileTypes | None = None,
        n: int | None = None,
        output_compression: int | None = None,
        output_format: Literal["png", "jpeg", "webp", "gif"] | None = None,
        partial_images: int | None = None,
        quality: Literal["low", "medium", "high", "xhigh", "max", "auto", "standard"] | None = None,
        resolution: str | None = None,
        response_format: Literal["url", "b64_json"] | None = None,
        safety_identifier: str | None = None,
        size: str | None = None,
        stream: bool,
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | AsyncStream: ...

    async def edit(
        self,
        *,
        model: str,
        image: ImageInput | list[ImageInput],
        prompt: str,
        aspect_ratio: str | None = None,
        background: Literal["transparent", "opaque", "auto"] | None = None,
        complexity: Literal["low", "medium", "high"] | None = None,
        frame_count: int | None = None,
        frame_duration_ms: int | None = None,
        input_fidelity: Literal["high", "low"] | None = None,
        markup: FileTypes | None = None,
        mask: FileTypes | None = None,
        n: int | None = None,
        output_compression: int | None = None,
        output_format: Literal["png", "jpeg", "webp", "gif"] | None = None,
        partial_images: int | None = None,
        quality: Literal["low", "medium", "high", "xhigh", "max", "auto", "standard"] | None = None,
        resolution: str | None = None,
        response_format: Literal["url", "b64_json"] | None = None,
        safety_identifier: str | None = None,
        size: str | None = None,
        stream: bool = False,
        user: str | None = None,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        extra_body: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
        **params: Any,
    ) -> KelnObject | AsyncStream:
        """Pictures changed by a prompt, `POST /v1/images/edits`, with the same answer as `generate`. `image` is one
        image or a list of them. Each is a file (bytes, a file object, a path, or a tuple (filename, content[, content
        type])), a link (an https link or a base64 data URL), or an `{"image_url": ...}` object. Files go as a
        multipart form, one file as `image` and a list as repeated `image[]`. With a link among them
        the edit goes as JSON in `images`, each file as a data URL. Without a `size`, `aspect_ratio` or `resolution`
        the model follows the shape of the picture. With `stream=True`, an `AsyncStream` of one `image_edit.completed`
        event."""
        images = image if isinstance(image, list) else [image]
        attached = {"markup": markup, "mask": mask}
        fields = {
            "prompt": prompt,
            "background": background,
            "complexity": complexity,
            "frame_count": frame_count,
            "frame_duration_ms": frame_duration_ms,
            "input_fidelity": input_fidelity,
            "model": model,
            "n": n,
            "output_compression": output_compression,
            "output_format": output_format,
            "partial_images": partial_images,
            "quality": quality,
            "response_format": response_format,
            "safety_identifier": safety_identifier,
            "size": size,
            "user": user,
            "aspect_ratio": aspect_ratio,
            "resolution": resolution,
        }
        operation, path = "image edit", "/v1/images/edits"
        options = _options(extra_headers, extra_query)
        if all(is_file(f) for f in [*images, *(f for f in attached.values() if f is not None)]):
            body = _body(fields, params, extra_body)
            if stream:
                body["stream"] = True
            name = "image[]" if isinstance(image, list) else "image"
            uploads = [(name, to_upload(f)) for f in images]
            uploads += [(field, to_upload(f)) for field, f in attached.items() if f is not None]
            form = multipart(form_fields(body), uploads)
            if stream:
                return await self._http.api_stream(operation, path, form=form, timeout=timeout, **options)
            raw, headers = await self._http.api_form(operation, path, form=form, timeout=timeout, **options)
            return self._http.api_object(operation, raw, headers)
        linked = {field: _image_entry(f) for field, f in attached.items() if f is not None}
        body = _body({"images": [_image_entry(f) for f in images], **fields, **linked}, params, extra_body)
        if stream:
            body["stream"] = True
            return await self._http.api_stream(operation, path, json=body, timeout=timeout, **options)
        return await self._http.api_json(operation, "POST", path, json=body, timeout=timeout, **options)


class AsyncModels(AsyncApiResource):
    """`keln.models`."""

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def list(
        self,
        *,
        extra_headers: Mapping[str, str] | None = None,
        extra_query: Mapping[str, Any] | None = None,
        timeout: Timeout = None,
    ) -> ModelList:
        """Every model a request can name, `GET /v1/models`: its context window, prices, what it takes and returns, and
        for some models their voices, sizes or thinking levels. Iterate the answer for each model, or read `data`."""
        answer = await self._http.api_json(
            "model list", "GET", "/v1/models", timeout=timeout, **_options(extra_headers, extra_query)
        )
        return ModelList(answer)
