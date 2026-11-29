"""Inference on api.keln.ai (chat, responses, embeddings, rerank, decisions, transcriptions, speech, images), against a
scripted stand-in. scripts/unasync.py turns this file into its sync twin."""

from __future__ import annotations

import base64
import io
import json
import struct
from typing import get_overloads

import httpx2
import pytest
from inference_helpers import API, KEY, Chunks, body_of, error, form_of, sse, stand_in

from keln import (
    AsyncKeln,
    AsyncStream,
    AuthenticationError,
    BadRequestError,
    ConflictError,
    InternalServerError,
    KelnApiError,
    KelnConnectionError,
    KelnObject,
    KelnTimeoutError,
    ModelList,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    RawResponse,
    SpeechAudio,
    UnprocessableEntityError,
)
from keln._shared import captured_responses

COMPLETION = {
    "id": "chatcmpl-1",
    "object": "chat.completion",
    "model": "test/chat",
    "choices": [{"index": 0, "message": {"role": "assistant", "content": "Paris."}, "finish_reason": "stop"}],
    "usage": {"prompt_tokens": 9, "completion_tokens": 2, "total_tokens": 11, "cost": 0.0000123},
}
MESSAGES = [{"role": "user", "content": "Capital of France?"}]


def chunk(content: str | None = None, finish: str | None = None) -> dict:
    delta = {} if content is None else {"content": content}
    return {"id": "chatcmpl-1", "object": "chat.completion.chunk", "model": "test/chat",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}


INTERRUPTED = {
    "id": "chatcmpl-keln", "object": "chat.completion.chunk", "model": "test/chat",
    "choices": [{"index": 0, "delta": {}, "finish_reason": "error"}],
    "error": {"message": "Serving capacity was lost mid-response and could not be recovered.", "type": "keln_error",
              "code": "stream_interrupted"},
}


def ok(body: dict, **headers: str) -> httpx2.Response:
    return httpx2.Response(200, json=body, headers={"x-keln-request-id": "req-ok", **headers})


def streamed(chunks: list[bytes], *, drop: bool = False) -> httpx2.Response:
    return httpx2.Response(200, stream=Chunks(chunks, drop=drop),
                           headers={"content-type": "text/event-stream", "x-keln-request-id": "req-stream"})


async def collect(stream: AsyncStream) -> list:
    return [c async for c in stream]


# ---------------------------------------------------------------- chat completions


async def test_a_completion_posts_its_body_to_the_api_address():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(COMPLETION)])) as client:
        completion = await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    request = seen[0]
    assert (request.method, str(request.url)) == ("POST", f"{API}/v1/chat/completions")
    assert request.headers["authorization"] == f"Bearer {KEY}"
    assert request.headers["x-keln-retry-count"] == "0"
    assert request.headers["x-keln-lang"] == "python"
    assert body_of(request) == {"model": "test/chat", "messages": MESSAGES}
    assert isinstance(completion, KelnObject)
    assert completion.choices[0].message.content == "Paris."
    assert completion["choices"][0]["message"]["content"] == "Paris."
    assert completion.usage.cost == 0.0000123
    assert completion._request_id == "req-ok"
    assert completion.choices[0].message.tool_calls is None, "a field the answer doesn't carry reads as None"
    assert completion.to_dict() == COMPLETION
    assert json.loads(json.dumps(completion)) == COMPLETION


async def test_every_other_argument_reaches_the_api_unchanged():
    seen: list[httpx2.Request] = []
    tools = [{"type": "function", "function": {"name": "f", "parameters": {"type": "object"}}}]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(COMPLETION)])) as client:
        await client.chat.completions.create(
            model="test/chat",
            messages=MESSAGES,
            temperature=0.2,
            tools=tools,
            reasoning_effort="low",
            keln_continuation=False,
            extra_body={"top_k": 5},
            extra_headers={"x-keln-trace": "t1"},
            extra_query={"debug": "1"},
        )
    request = seen[0]
    assert body_of(request) == {"model": "test/chat", "messages": MESSAGES, "temperature": 0.2, "tools": tools,
                                "reasoning_effort": "low", "keln_continuation": False, "top_k": 5}
    assert request.headers["x-keln-trace"] == "t1"
    assert request.url.params["debug"] == "1"


async def test_a_streamed_completion_yields_chunks_to_done():
    seen: list[httpx2.Request] = []
    usage = {**chunk(), "usage": {"total_tokens": 11}, "choices": []}
    body = sse(chunk("Pa"), chunk("ris."), chunk(finish="stop"), usage)
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [streamed(body)])) as client:
        stream = await client.chat.completions.create(model="test/chat", messages=MESSAGES, stream=True,
                                                      stream_options={"include_usage": True})
        chunks = await collect(stream)
    assert body_of(seen[0])["stream"] is True
    assert body_of(seen[0])["stream_options"] == {"include_usage": True}
    assert seen[0].headers["accept"] == "text/event-stream"
    assert stream.request_id == "req-stream"
    assert "".join(c.choices[0].delta.content or "" for c in chunks if c.choices) == "Paris."
    assert chunks[-1].usage.total_tokens == 11
    assert all(isinstance(c, KelnObject) for c in chunks)


async def test_a_stream_keln_could_not_finish_raises_its_code_after_the_delivered_text():
    body = sse(chunk("Par"), INTERRUPTED, chunk(finish="error"))
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [streamed(body)])) as client:
        stream = await client.chat.completions.create(model="test/chat", messages=MESSAGES, stream=True)
        got = []
        with pytest.raises(KelnApiError) as e:
            async for c in stream:
                got.append(c)
    assert [c.choices[0].delta.content for c in got] == ["Par"]
    assert e.value.code == "stream_interrupted"
    assert e.value.status is None
    assert e.value.request_id == "req-stream"


async def test_a_stream_error_never_carries_the_key():
    error = {"message": f"upstream refused Authorization: Bearer {KEY}", "type": f"keln_error {KEY}",
             "code": "stream_interrupted", "param": KEY}
    body = sse(chunk("Par"), {**INTERRUPTED, "error": error})
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [streamed(body)])) as client:
        stream = await client.chat.completions.create(model="test/chat", messages=MESSAGES, stream=True)
        with pytest.raises(KelnApiError) as e:
            await collect(stream)
    failure = e.value
    assert KEY not in str(failure) and KEY not in failure.message and KEY not in failure.body
    assert KEY not in (failure.type or "") and KEY not in (failure.param or "")
    assert failure.code == "stream_interrupted" and "Bearer [redacted]" in failure.message


async def test_a_stream_that_drops_raises_and_is_not_sent_again():
    seen: list[httpx2.Request] = []
    dropped = streamed(sse(chunk("Pa"), done=False), drop=True)
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [dropped])) as client:
        stream = await client.chat.completions.create(model="test/chat", messages=MESSAGES, stream=True)
        with pytest.raises(KelnConnectionError, match="the connection closed before the stream finished"):
            await collect(stream)
    assert len(seen) == 1


async def test_a_stream_without_done_ends_where_its_body_ends():
    """Only a transport failure raises: a clean end of the body is the end of the stream."""
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [streamed(sse(chunk("Pa"), done=False))])) as client:
        stream = await client.chat.completions.create(model="test/chat", messages=MESSAGES, stream=True)
        got = await collect(stream)
    assert [c.choices[0].delta.content for c in got] == ["Pa"]


async def test_a_stream_event_that_is_not_json_raises():
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [streamed([b"data: {not json\n\n"])])) as client:
        stream = await client.chat.completions.create(model="test/chat", messages=MESSAGES, stream=True)
        with pytest.raises(KelnApiError, match="not JSON"):
            await collect(stream)


async def test_opening_a_stream_is_retried_and_the_retry_streams():
    seen: list[httpx2.Request] = []
    answers = [error(503), streamed(sse(chunk("ok"), chunk(finish="stop")))]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        stream = await client.chat.completions.create(model="test/chat", messages=MESSAGES, stream=True)
        chunks = await collect(stream)
    assert [r.headers["x-keln-retry-count"] for r in seen] == ["0", "1"]
    assert chunks[0].choices[0].delta.content == "ok"


async def test_a_stream_closes_early_on_close():
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [streamed(sse(chunk("a"), chunk("b")))])) as client:
        async with await client.chat.completions.create(model="test/chat", messages=MESSAGES, stream=True) as stream:
            first = await stream.__anext__()
        assert first.choices[0].delta.content == "a"
        assert stream.response.is_closed


# ---------------------------------------------------------------- responses


async def test_a_response_posts_input_and_reads_back():
    seen: list[httpx2.Request] = []
    answer = {"id": "resp_1", "object": "response", "status": "completed", "output_text": "Paris.",
              "output": [{"type": "message", "content": [{"type": "output_text", "text": "Paris."}]}]}
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(answer)])) as client:
        response = await client.responses.create(
            model="test/chat", input="Capital of France?", instructions="Be brief."
        )
    assert str(seen[0].url) == f"{API}/v1/responses"
    assert body_of(seen[0]) == {"model": "test/chat", "input": "Capital of France?", "instructions": "Be brief."}
    assert response.output[0].content[0].text == "Paris."


async def test_a_streamed_response_passes_every_event_through_failure_events_included():
    events = sse(("response.created", {"type": "response.created", "response": {"id": "resp_1"}}),
                 ("response.output_text.delta", {"type": "response.output_text.delta", "delta": "Pa"}),
                 ("error", {"type": "error", "code": "stream_interrupted", "message": "lost", "param": None}),
                 ("response.failed", {"type": "response.failed", "response": {"id": "resp_1", "status": "failed"}}))
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [streamed(events)])) as client:
        stream = await client.responses.create(
            model="test/chat", input=[{"role": "user", "content": "hi"}], stream=True
        )
        got = await collect(stream)
    assert [e.type for e in got] == ["response.created", "response.output_text.delta", "error", "response.failed"]
    assert got[2].code == "stream_interrupted"


# ---------------------------------------------------------------- embeddings


def b64(values: list[float]) -> str:
    return base64.b64encode(struct.pack(f"<{len(values)}f", *values)).decode()


async def test_embeddings_ask_for_base64_and_hand_back_floats():
    seen: list[httpx2.Request] = []
    answer = {"object": "list", "model": "test/embed", "usage": {"prompt_tokens": 2, "total_tokens": 2},
              "data": [{"object": "embedding", "index": 0, "embedding": b64([0.25, -1.5, 3.0])}]}
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(answer)])) as client:
        result = await client.embeddings.create(model="test/embed", input="hello", dimensions=3)
    assert body_of(seen[0]) == {"model": "test/embed", "input": "hello", "dimensions": 3, "encoding_format": "base64"}
    assert result.data[0].embedding == [0.25, -1.5, 3.0]


async def test_an_asked_encoding_comes_back_as_sent():
    seen: list[httpx2.Request] = []
    floats = {"object": "list", "data": [{"index": 0, "embedding": [0.5, 0.25]}], "model": "m", "usage": {}}
    raw = {"object": "list", "data": [{"index": 0, "embedding": b64([0.5])}], "model": "m", "usage": {}}
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(floats), ok(raw)])) as client:
        a = await client.embeddings.create(model="m", input=["a", "b"], encoding_format="float")
        b = await client.embeddings.create(model="m", input="a", encoding_format="base64", user="u-1")
    assert body_of(seen[0]) == {"model": "m", "input": ["a", "b"], "encoding_format": "float"}
    assert body_of(seen[1]) == {"model": "m", "input": "a", "user": "u-1", "encoding_format": "base64"}
    assert a.data[0].embedding == [0.5, 0.25]
    assert b.data[0].embedding == raw["data"][0]["embedding"], "base64 asked for, base64 returned"


# ---------------------------------------------------------------- rerank and decisions


async def test_rerank_posts_its_body_and_reads_results():
    seen: list[httpx2.Request] = []
    answer = {"object": "rerank", "model": "test/rerank", "usage": {"prompt_tokens": 260, "total_tokens": 260},
              "results": [{"index": 1, "relevance_score": 0.96, "document": {"text": "Paris."}}]}
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(answer)])) as client:
        result = await client.rerank.create(
            model="test/rerank",
            query="capital?",
            documents=["Berlin.", {"text": "Paris."}],
            top_n=1,
            return_documents=True,
            instruction="Find the city.",
        )
    assert str(seen[0].url) == f"{API}/v1/rerank"
    assert body_of(seen[0]) == {
        "model": "test/rerank",
        "query": "capital?",
        "documents": ["Berlin.", {"text": "Paris."}],
        "top_n": 1,
        "return_documents": True,
        "instruction": "Find the city.",
    }
    assert (result.results[0].index, result.results[0].relevance_score) == (1, 0.96)
    assert result.results[0].document.text == "Paris."


async def test_a_decision_posts_the_system_one_body():
    seen: list[httpx2.Request] = []
    answer = {
        "model": "test/decide",
        "answers": {"blue": {"answer": "yes", "probability": 0.9}},
        "usage": {"cost": 0.0001},
    }
    questions = {"blue": {"type": "noul", "instructions": "Is the sky blue?"}}
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(answer)])) as client:
        result = await client.decisions.create(model="test/decide", state="A clear day.", questions=questions)
    assert str(seen[0].url) == f"{API}/v1/decisions"
    assert body_of(seen[0]) == {"model": "test/decide", "state": "A clear day.", "questions": questions}
    assert result.answers.blue.answer == "yes"


# ---------------------------------------------------------------- transcriptions

CLIP = b"RIFF\x24\x00\x00\x00WAVEfmt " + bytes(28)
TRANSCRIPTION = {"text": "Good afternoon.", "usage": {"type": "duration", "seconds": 4.0, "cost": 0.000111}}


async def test_a_transcription_uploads_the_file_as_a_multipart_form():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(TRANSCRIPTION)])) as client:
        result = await client.audio.transcriptions.create(model="test/transcribe", file=("clip.wav", CLIP, "audio/wav"))
    request = seen[0]
    assert (request.method, str(request.url)) == ("POST", f"{API}/v1/audio/transcriptions")
    assert request.headers["content-type"].startswith("multipart/form-data; boundary=")
    assert request.headers["x-keln-retry-count"] == "0"
    assert form_of(request) == [("model", None, None, b"test/transcribe"), ("file", "clip.wav", "audio/wav", CLIP)]
    assert isinstance(result, KelnObject) and result.text == "Good afternoon."
    assert (result.usage.seconds, result.usage.cost, result._request_id) == (4.0, 0.000111, "req-ok")


async def test_lists_go_as_bracket_fields_and_every_other_argument_reaches_the_api():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok({"task": "transcribe", "text": "a"})])) as client:
        result = await client.audio.transcriptions.create(
            model="test/transcribe",
            file=CLIP,
            response_format="verbose_json",
            timestamp_granularities=["word", "segment"],
            language="en",
            keywords=["Keln"],
            diarize=True,
            keyterms=["Azure"],
            provider={"zdr": True},
            extra_body={"temperature": 0},
            extra_headers={"x-keln-trace": "t1"},
            extra_query={"debug": "1"},
        )
    fields = [(name, value.decode()) for name, filename, _, value in form_of(seen[0]) if filename is None]
    assert fields == [
        ("model", "test/transcribe"), ("keywords[]", "Keln"), ("language", "en"), ("response_format", "verbose_json"),
        ("timestamp_granularities[]", "word"), ("timestamp_granularities[]", "segment"), ("diarize", "true"),
        ("keyterms[]", "Azure"), ("provider[zdr]", "true"), ("temperature", "0"),
    ]
    files = [f[:2] for f in form_of(seen[0]) if f[0] == "file"]
    assert files == [("file", "upload")], "a bare body is named as httpx names it"
    assert seen[0].headers["x-keln-trace"] == "t1" and seen[0].url.params["debug"] == "1"
    assert result.task == "transcribe"


@pytest.mark.parametrize("fmt", ["text", "srt", "vtt"])
async def test_text_formats_come_back_as_a_string(fmt):
    body = "1\n00:00:00,000 --> 00:00:01,000\nGood afternoon.\n"
    answers = [httpx2.Response(200, content=body.encode(), headers={"content-type": "text/plain; charset=utf-8"})]
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        result = await client.audio.transcriptions.create(model="m", file=CLIP, response_format=fmt)
    assert result == body and isinstance(result, str)
    assert ("response_format", None, None, fmt.encode()) in form_of(seen[0])


async def test_a_path_and_a_file_object_are_read_and_named(tmp_path):
    path = tmp_path / "meeting.wav"
    path.write_bytes(CLIP)
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(TRANSCRIPTION), ok(TRANSCRIPTION)])) as client:
        await client.audio.transcriptions.create(model="m", file=path)
        with open(path, "rb") as f:
            await client.audio.transcriptions.create(model="m", file=f)
    for request in seen:
        # the content type is the HTTP library's guess from the name
        assert [p[1:] for p in form_of(request) if p[0] == "file"] == [("meeting.wav", "audio/x-wav", CLIP)]


async def test_a_retried_upload_sends_the_same_bytes(sleeps):
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [error(503), ok(TRANSCRIPTION)])) as client:
        result = await client.audio.transcriptions.create(model="m", file=io.BytesIO(CLIP))
    assert result.text == "Good afternoon."
    assert [r.headers["x-keln-retry-count"] for r in seen] == ["0", "1"]
    assert [p[3] for r in seen for p in form_of(r) if p[0] == "file"] == [CLIP, CLIP], "a file object is read once"


async def test_a_refused_transcription_raises_its_class_and_code():
    answers = [error(400, "param_not_supported", "This model has no temperature setting. Send 0 or leave it out.")]
    async with AsyncKeln(api_key=KEY, transport=stand_in([], answers)) as client:
        with pytest.raises(BadRequestError) as caught:
            await client.audio.transcriptions.create(model="m", file=CLIP, temperature=0.4)
    assert caught.value.code == "param_not_supported"


# ---------------------------------------------------------------- speech

MP3 = b"\xff\xfb\x90\x00" + bytes(400)
SPEECH_HEADERS = {"content-type": "audio/mpeg", "x-keln-request-id": "req-sp", "x-keln-usage-prompt-tokens": "8",
                  "x-keln-usage-completion-tokens": "50", "x-keln-usage-cost": "0.001135",
                  "x-keln-audio-seconds": "2.000"}


def spoken(content: bytes = MP3, **headers: str) -> httpx2.Response:
    return httpx2.Response(200, content=content, headers={**SPEECH_HEADERS, **headers})


async def test_speech_posts_its_body_and_returns_the_audio_with_its_usage(tmp_path):
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [spoken()])) as client:
        audio = await client.audio.speech.create(model="google/gemini-3.8-flash-tts", input="Good afternoon.",
                                                 voice="Kore", instructions="Warmly")
    request = seen[0]
    assert (request.method, str(request.url)) == ("POST", f"{API}/v1/audio/speech")
    assert body_of(request) == {"model": "google/gemini-3.8-flash-tts", "input": "Good afternoon.", "voice": "Kore",
                                "instructions": "Warmly"}, "unset fields are left out: the API's defaults apply"
    assert isinstance(audio, SpeechAudio) and audio.content == MP3 and audio.read() == MP3
    assert audio.content_type == "audio/mpeg" and audio._request_id == "req-sp"
    assert (audio.usage.prompt_tokens, audio.usage.completion_tokens, audio.usage.cost, audio.usage.seconds) == (
        8, 50, 0.001135, 2.0)
    path = tmp_path / "hello.mp3"
    audio.write_to_file(path)
    assert path.read_bytes() == MP3


async def test_turns_and_every_other_argument_reach_the_api():
    seen: list[httpx2.Request] = []
    turns = [{"text": "Hi.", "voice": "Kore"}, {"text": "Hello.", "voice": "Puck", "instructions": "Cheerfully"}]
    wav = spoken(b"RIFF....", **{"content-type": "audio/wav"})
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [wav])) as client:
        audio = await client.audio.speech.create(model="m", input=turns, response_format="wav", speed=1,
                                                 provider={"zdr": True}, extra_body={"user": "u1"},
                                                 extra_headers={"x-keln-trace": "t1"}, extra_query={"debug": "1"})
    assert body_of(seen[0]) == {"model": "m", "input": turns, "response_format": "wav", "speed": 1,
                                "provider": {"zdr": True}, "user": "u1"}
    assert seen[0].headers["x-keln-trace"] == "t1" and seen[0].url.params["debug"] == "1"
    assert audio.content_type == "audio/wav"


async def test_speech_without_usage_headers_reads_none_and_a_retry_asks_again(sleeps):
    seen: list[httpx2.Request] = []
    bare = httpx2.Response(200, content=MP3, headers={"content-type": "audio/mpeg"})
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [error(503), bare])) as client:
        audio = await client.audio.speech.create(model="m", input="Hi.")
    assert [r.headers["x-keln-retry-count"] for r in seen] == ["0", "1"]
    assert audio.content == MP3 and audio.usage.cost is None and audio._request_id is None


async def test_a_refused_speech_request_raises_its_class_and_code():
    answers = [error(400, "voice_not_supported", "`alloy` isn't a voice of this model.")]
    async with AsyncKeln(api_key=KEY, transport=stand_in([], answers)) as client:
        with pytest.raises(BadRequestError) as caught:
            await client.audio.speech.create(model="m", input="Hi.", voice="alloy")
    assert caught.value.code == "voice_not_supported"


async def test_a_json_format_answer_that_is_not_json_raises():
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [httpx2.Response(200, content=b"plain words")])) as client:
        with pytest.raises(KelnApiError, match="not a JSON object"):
            await client.audio.transcriptions.create(model="m", file=CLIP)


async def test_a_file_that_is_not_bytes_a_file_or_a_path_is_refused():
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [])) as client:
        with pytest.raises(TypeError, match="bytes, a binary file object, a path, or a"):
            await client.audio.transcriptions.create(model="m", file="meeting.wav")  # type: ignore[arg-type]


# ---------------------------------------------------------------- images

PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00@\x00\x00\x00@\x08\x02\x00\x00\x00"
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01" + bytes(16)
PICTURE = base64.b64encode(PNG).decode()
# The counts for a 1K picture with the model's default thinking, as the API bills them.
IMAGE_USAGE = {"input_tokens": 15, "output_tokens": 1904, "total_tokens": 1919,
               "input_tokens_details": {"text_tokens": 15, "image_tokens": 0},
               "output_tokens_details": {"image_tokens": 1120, "text_tokens": 784}, "cost": 0.045427875}
# The API's answer: the usual image envelope with `media_type` and `usage.cost` added.
IMAGE = {"created": 1794294328, "data": [{"b64_json": PICTURE, "media_type": "image/png"}], "background": "opaque",
         "output_format": "png", "size": "1024x1024", "usage": IMAGE_USAGE}
# A request the model's filter refused, as the API answers it.
BLOCKED = {"error": {"message": "The image was blocked by the model's safety filter. Change the prompt and try again.",
                     "type": "image_generation_user_error", "code": "moderation_blocked",
                     "moderation_details": {"moderation_stage": "output"}}}


def drawn(event: str) -> httpx2.Response:
    """The API's streamed answer: one completed event with the picture, then the end marker, nothing before it."""
    data = {"type": event, "b64_json": PICTURE, "media_type": "image/png", "created_at": 1794294328,
            "size": "1024x1024", "quality": "auto", "background": "opaque", "output_format": "png",
            "usage": IMAGE_USAGE}
    return streamed(sse((event, data), comments=False))


def files_of(request: httpx2.Request) -> list[tuple[str, str | None, str | None, bytes]]:
    return [part for part in form_of(request) if part[1] is not None]


def text_of(request: httpx2.Request) -> list[tuple[str, str]]:
    return [(name, value.decode()) for name, filename, _, value in form_of(request) if filename is None]


async def test_a_picture_is_generated_from_a_json_body():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(IMAGE)])) as client:
        result = await client.images.generate(model="google/gemini-nano-banana-2.1", prompt="A lighthouse at dawn.")
    request = seen[0]
    assert (request.method, str(request.url)) == ("POST", f"{API}/v1/images/generations")
    assert request.headers["content-type"] == "application/json"
    assert request.headers["x-keln-retry-count"] == "0"
    assert body_of(request) == {"model": "google/gemini-nano-banana-2.1", "prompt": "A lighthouse at dawn."}, (
        "unset fields are left out: the API's defaults apply")
    assert isinstance(result, KelnObject)
    assert base64.b64decode(result.data[0].b64_json) == PNG
    assert (result.data[0].media_type, result.size, result.output_format) == ("image/png", "1024x1024", "png")
    assert result.usage.output_tokens_details.image_tokens == 1120 and result.usage.cost == 0.045427875
    assert result._request_id == "req-ok"
    assert result.to_dict() == IMAGE


async def test_every_named_field_and_every_other_argument_reach_the_api():
    seen: list[httpx2.Request] = []
    references = [{"type": "image_url", "image_url": {"url": "https://example.com/room.png"}}]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(IMAGE)])) as client:
        await client.images.generate(
            model="m",
            prompt="A lighthouse at dawn.",
            aspect_ratio="16:9",
            resolution="2K",
            size="auto",
            output_format="jpeg",
            n=1,
            quality="auto",
            background="opaque",
            moderation="auto",
            response_format="b64_json",
            user="u-1",
            safety_identifier="s-1",
            input_references=references,
            provider={"zdr": True},
            extra_body={"partial_images": 0},
            extra_headers={"x-keln-trace": "t1"},
            extra_query={"debug": "1"},
        )
    assert body_of(seen[0]) == {
        "model": "m", "prompt": "A lighthouse at dawn.", "background": "opaque", "moderation": "auto", "n": 1,
        "output_format": "jpeg", "quality": "auto", "response_format": "b64_json", "safety_identifier": "s-1",
        "size": "auto", "user": "u-1", "aspect_ratio": "16:9", "resolution": "2K", "input_references": references,
        "provider": {"zdr": True}, "partial_images": 0,
    }
    assert seen[0].headers["x-keln-trace"] == "t1" and seen[0].url.params["debug"] == "1"


async def test_a_streamed_picture_is_its_one_completed_event():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [drawn("image_generation.completed")])) as client:
        stream = await client.images.generate(model="m", prompt="A lighthouse at dawn.", stream=True)
        events = await collect(stream)
    assert str(seen[0].url) == f"{API}/v1/images/generations"
    assert body_of(seen[0]) == {"model": "m", "prompt": "A lighthouse at dawn.", "stream": True}
    assert seen[0].headers["accept"] == "text/event-stream"
    assert [e.type for e in events] == ["image_generation.completed"], "the stream stops at [DONE]"
    assert base64.b64decode(events[0].b64_json) == PNG
    assert (events[0].size, events[0].usage.cost, stream.request_id) == ("1024x1024", 0.045427875, "req-stream")


async def test_an_edit_uploads_one_file_as_a_multipart_form(tmp_path):
    path = tmp_path / "room.png"
    path.write_bytes(PNG)
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(IMAGE)])) as client:
        result = await client.images.edit(model="m", image=path, prompt="Make the walls blue.")
    request = seen[0]
    assert (request.method, str(request.url)) == ("POST", f"{API}/v1/images/edits")
    assert request.headers["content-type"].startswith("multipart/form-data; boundary=")
    # What `images.edit(image=path, prompt=..., model=...)` sends: its text fields in their order, then the file under
    # `image`, named by its path and typed by the HTTP library's guess from the name.
    assert form_of(request) == [("prompt", None, None, b"Make the walls blue."), ("model", None, None, b"m"),
                                ("image", "room.png", "image/png", PNG)]
    assert base64.b64decode(result.data[0].b64_json) == PNG and result._request_id == "req-ok"


async def test_an_edit_with_two_files_sends_each_as_image_brackets(tmp_path):
    path = tmp_path / "room.png"
    path.write_bytes(PNG)
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(IMAGE), ok(IMAGE)])) as client:
        with open(path, "rb") as room:
            await client.images.edit(
                model="m",
                image=[room, ("lamp.jpg", JPEG, "image/jpeg")],
                prompt="Put the lamp from the second picture on the desk in the first.",
                n=1,
                size="auto",
                resolution="1K",
                partial_images=0,
                session_id="s-1",
            )
        await client.images.edit(model="m", image=[PNG], prompt="Make it blue.")
    assert files_of(seen[0]) == [("image[]", "room.png", "image/png", PNG), ("image[]", "lamp.jpg", "image/jpeg", JPEG)]
    assert text_of(seen[0]) == [
        ("prompt", "Put the lamp from the second picture on the desk in the first."), ("model", "m"), ("n", "1"),
        ("partial_images", "0"), ("size", "auto"), ("resolution", "1K"), ("session_id", "s-1"),
    ], "numbers go as text, as every form field does"
    assert files_of(seen[1]) == [("image[]", "upload", "application/octet-stream", PNG)], (
        "a list of one is still a list, and bare bytes are named as httpx names them")


async def test_a_mask_goes_as_a_file_and_the_apis_refusal_raises_its_code():
    seen: list[httpx2.Request] = []
    refused = error(400, "param_not_supported", "This model has no mask. Say in the prompt which part to change.")
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [refused])) as client:
        with pytest.raises(BadRequestError) as caught:
            await client.images.edit(model="m", image=("room.png", PNG), mask=("mask.png", PNG), prompt="p")
    assert [part[:2] for part in files_of(seen[0])] == [("image", "room.png"), ("mask", "mask.png")]
    assert caught.value.code == "param_not_supported" and len(seen) == 1


async def test_an_edit_from_a_link_goes_as_the_json_form():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(IMAGE)])) as client:
        result = await client.images.edit(
            model="m", image="https://example.com/room.png", prompt="Make the walls blue.", aspect_ratio="16:9"
        )
    assert seen[0].headers["content-type"] == "application/json"
    assert body_of(seen[0]) == {"images": ["https://example.com/room.png"], "prompt": "Make the walls blue.",
                                "model": "m", "aspect_ratio": "16:9"}
    assert result.size == "1024x1024"


async def test_files_beside_a_link_go_as_data_urls(tmp_path):
    path = tmp_path / "lamp.jpg"
    path.write_bytes(JPEG)
    seen: list[httpx2.Request] = []
    linked = {"image_url": "data:image/png;base64," + PICTURE}
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(IMAGE)])) as client:
        await client.images.edit(
            model="m",
            image=["https://example.com/room.png", path, PNG, linked],
            mask=("mask.png", PNG),
            prompt="Put the lamp in the room.",
        )
    assert body_of(seen[0])["images"] == [
        "https://example.com/room.png",
        "data:image/jpeg;base64," + base64.b64encode(JPEG).decode(),
        "data:application/octet-stream;base64," + PICTURE,
        linked,
    ], "a file is typed as its multipart part would be; the API reads the type from its bytes"
    assert body_of(seen[0])["mask"] == "data:image/png;base64," + PICTURE, "the API names its refusal of a mask"


async def test_a_streamed_edit_sends_stream_in_the_form_and_reads_its_completed_event():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [drawn("image_edit.completed")])) as client:
        stream = await client.images.edit(model="m", image=[PNG, JPEG], prompt="p", stream=True)
        events = await collect(stream)
    assert str(seen[0].url) == f"{API}/v1/images/edits"
    assert text_of(seen[0]) == [("prompt", "p"), ("model", "m"), ("stream", "true")]
    assert [part[0] for part in files_of(seen[0])] == ["image[]", "image[]"]
    assert seen[0].headers["accept"] == "text/event-stream"
    assert [e.type for e in events] == ["image_edit.completed"]
    assert base64.b64decode(events[0].b64_json) == PNG


async def test_a_streamed_edit_from_a_link_streams_too():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [drawn("image_edit.completed")])) as client:
        stream = await client.images.edit(model="m", image="https://example.com/room.png", prompt="p", stream=True)
        events = await collect(stream)
    assert str(seen[0].url) == f"{API}/v1/images/edits"
    assert body_of(seen[0]) == {"images": ["https://example.com/room.png"], "prompt": "p", "model": "m", "stream": True}
    assert [e.type for e in events] == ["image_edit.completed"]


@pytest.mark.parametrize("route", ["generate", "edit"])
async def test_a_blocked_request_raises_bad_request_with_its_stage_and_is_not_sent_again(route):
    seen: list[httpx2.Request] = []
    blocked = httpx2.Response(400, json=BLOCKED, headers={"x-keln-request-id": "req-blocked"})
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [blocked])) as client:
        with pytest.raises(BadRequestError) as caught:
            if route == "generate":
                await client.images.generate(model="m", prompt="p")
            else:
                await client.images.edit(model="m", image=PNG, prompt="p")
    e = caught.value
    assert len(seen) == 1, "a block is the prompt's to change: never tried again"
    assert (e.status, e.code, e.type, e.request_id) == (400, "moderation_blocked", "image_generation_user_error",
                                                        "req-blocked")
    assert json.loads(e.body)["error"]["moderation_details"]["moderation_stage"] == "output"


async def test_a_busy_edit_waits_as_asked_and_sends_the_same_files_again(sleeps):
    seen: list[httpx2.Request] = []
    busy = error(503, message="Image requests are busy on this server right now.", headers={"retry-after": "2"})
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [busy, ok(IMAGE)])) as client:
        result = await client.images.edit(model="m", image=[io.BytesIO(PNG), io.BytesIO(JPEG)], prompt="p")
    assert result.data[0].b64_json == PICTURE
    assert [r.headers["x-keln-retry-count"] for r in seen] == ["0", "1"]
    assert [[part[3] for part in files_of(r)] for r in seen] == [[PNG, JPEG], [PNG, JPEG]], "each file is read once"
    assert sleeps == [2.0]


# ---------------------------------------------------------------- retries and errors


async def test_a_busy_api_is_tried_again_with_the_try_counted(sleeps):
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [error(503), error(502), ok(COMPLETION)])) as client:
        completion = await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert completion.id == "chatcmpl-1"
    assert [r.headers["x-keln-retry-count"] for r in seen] == ["0", "1", "2"]
    assert 0.375 <= sleeps[0] <= 0.5 and 0.75 <= sleeps[1] <= 1.0, "0.5 s then 1 s, less up to 25%"


@pytest.mark.parametrize("status", [408, 409, 429, 500, 502, 503, 504])
async def test_each_retryable_status_is_tried_again(status):
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [error(status), ok(COMPLETION)])) as client:
        await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert len(seen) == 2


@pytest.mark.parametrize(
    "status,cls",
    [(400, BadRequestError), (401, AuthenticationError), (402, KelnApiError), (403, PermissionDeniedError),
     (404, NotFoundError), (422, UnprocessableEntityError)],
)
async def test_a_refusal_raises_its_class_at_once(status, cls):
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [error(status, "model_not_found")])) as client:
        with pytest.raises(cls) as e:
            await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert len(seen) == 1
    assert type(e.value) is cls
    assert (e.value.status, e.value.code, e.value.request_id) == (status, "model_not_found", f"req-{status}")


async def test_after_max_retries_the_last_failure_raises(sleeps):
    seen: list[httpx2.Request] = []
    answers = [error(500), error(500), error(500, "upstream_incomplete")]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        with pytest.raises(InternalServerError) as e:
            await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert len(seen) == 3, "the first try and the default 2 retries"
    assert e.value.code == "upstream_incomplete"
    assert len(sleeps) == 2


async def test_max_retries_zero_sends_once_and_a_conflict_raises_its_class():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, max_retries=0, transport=stand_in(seen, [error(409)])) as client:
        with pytest.raises(ConflictError):
            await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert len(seen) == 1


async def test_retry_after_is_honoured(sleeps):
    answers = [error(429, headers={"retry-after": "3"}), error(503, headers={"retry-after-ms": "250"}), ok(COMPLETION)]
    async with AsyncKeln(api_key=KEY, transport=stand_in([], answers)) as client:
        await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert sleeps == [3.0, 0.25]


async def test_a_wait_past_two_minutes_is_not_waited():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [error(429, headers={"retry-after": "121"})])) as client:
        with pytest.raises(RateLimitError):
            await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert len(seen) == 1


async def test_x_should_retry_is_obeyed_both_ways():
    seen: list[httpx2.Request] = []
    answers = [
        error(503, headers={"x-should-retry": "false"}),
        error(400, headers={"x-should-retry": "true"}),
        ok(COMPLETION),
    ]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        with pytest.raises(InternalServerError):
            await client.chat.completions.create(model="test/chat", messages=MESSAGES)
        await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert len(seen) == 3


async def test_x_should_retry_decides_before_a_long_retry_after(sleeps):
    """`true` tries again with the usual backoff, not the long wait, and `false` never tries again."""
    seen: list[httpx2.Request] = []
    answers = [
        error(503, headers={"x-should-retry": "true", "retry-after": "300"}),
        ok(COMPLETION),
        error(429, headers={"x-should-retry": "false", "retry-after": "1"}),
    ]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        completion = await client.chat.completions.create(model="test/chat", messages=MESSAGES)
        with pytest.raises(RateLimitError):
            await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert completion.id == "chatcmpl-1" and len(seen) == 3
    assert len(sleeps) == 1 and 0.375 <= sleeps[0] <= 0.5, sleeps


async def test_a_transport_failure_is_tried_again(sleeps):
    seen: list[httpx2.Request] = []
    answers = [httpx2.ConnectError("connection refused"), httpx2.ReadError("reset"), ok(COMPLETION)]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        completion = await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert completion.id == "chatcmpl-1"
    assert len(seen) == 3


async def test_a_transport_failure_that_outlasts_the_retries_raises_without_the_key():
    answers = [httpx2.ConnectError(f"refused, key {KEY}")] * 3
    async with AsyncKeln(api_key=KEY, transport=stand_in([], answers)) as client:
        with pytest.raises(KelnConnectionError) as e:
            await client.embeddings.create(model="m", input="x")
    assert KEY not in str(e.value)


async def test_an_answer_cut_halfway_is_asked_for_again():
    seen: list[httpx2.Request] = []
    cut = httpx2.Response(200, stream=Chunks([b'{"id": "chat'], drop=True))
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [cut, ok(COMPLETION)])) as client:
        completion = await client.chat.completions.create(model="test/chat", messages=MESSAGES)
    assert completion.id == "chatcmpl-1"
    assert len(seen) == 2


async def test_a_wait_the_timeout_cannot_cover_raises_now(sleeps):
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [error(503, headers={"retry-after": "60"})])) as client:
        with pytest.raises(InternalServerError):
            await client.chat.completions.create(model="test/chat", messages=MESSAGES, timeout=5)
    assert (len(seen), sleeps) == (1, [])


async def test_a_call_past_its_timeout_raises_the_timeout_error():
    def slow(request: httpx2.Request) -> httpx2.Response:
        raise httpx2.ReadTimeout("timed out", request=request)

    async with AsyncKeln(api_key=KEY, transport=stand_in([], [slow])) as client:
        with pytest.raises((KelnTimeoutError, KelnConnectionError)):
            await client.chat.completions.create(model="test/chat", messages=MESSAGES, timeout=0.000001)


async def test_an_answer_that_is_not_a_json_object_raises():
    answers = [httpx2.Response(200, content=b"[1, 2]")]
    async with AsyncKeln(api_key=KEY, transport=stand_in([], answers)) as client:
        with pytest.raises(KelnApiError, match="not a JSON object"):
            await client.rerank.create(model="m", query="q", documents=["a"])


async def test_max_retries_must_be_a_count():
    from keln import KelnError

    with pytest.raises(KelnError):
        AsyncKeln(api_key=KEY, max_retries=-1)


# ---------------------------------------------------------------- the model list

MODELS = {
    "object": "list",
    "data": [
        {"id": "a/chat", "object": "model", "owned_by": "keln", "created": 1783468800, "context_length": 131072,
         "input_modalities": ["text"], "output_modalities": ["text"],
         "pricing": {"prompt": "0.0000003", "completion": "0.0000012"}},
        {"id": "b/tts", "object": "model", "owned_by": "keln", "created": 1783468800, "input_modalities": ["text"],
         "output_modalities": ["speech"], "pricing": {"prompt": "0.0000005", "completion": "0.00001"},
         "supported_voices": ["Kore", "Puck"]},
    ],
}


async def test_the_model_list_is_a_get_with_the_key_and_no_body():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [ok(MODELS)])) as client:
        models = await client.models.list()
    request = seen[0]
    assert (request.method, str(request.url)) == ("GET", f"{API}/v1/models")
    assert request.headers["authorization"] == f"Bearer {KEY}"
    assert "content-type" not in request.headers
    assert request.content == b""
    assert isinstance(models, ModelList)
    assert [m.id for m in models] == ["a/chat", "b/tts"]
    assert len(models) == 2
    assert models[1].supported_voices == ["Kore", "Puck"]
    assert models.data[0].pricing.prompt == "0.0000003"
    assert models._request_id == "req-ok"
    assert models.to_dict() == MODELS


async def test_the_model_list_retries_a_busy_api_with_the_same_get_and_sends_the_options():
    seen: list[httpx2.Request] = []
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, [error(503), ok(MODELS)])) as client:
        await client.models.list(extra_headers={"x-keln-trace": "t1"}, extra_query={"a": "1"})
    assert [(r.method, str(r.url), r.headers["x-keln-retry-count"], r.headers["x-keln-trace"]) for r in seen] == [
        ("GET", f"{API}/v1/models?a=1", "0", "t1"),
        ("GET", f"{API}/v1/models?a=1", "1", "t1"),
    ]


async def test_the_model_list_raises_a_refusal():
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [error(401)])) as client:
        with pytest.raises(AuthenticationError):
            await client.models.list()


# ---------------------------------------------------------------- with_raw_response

SERVED = {
    "x-keln-mode": "standard",
    "x-keln-lite-fallback": "no_lite_pair",
    "x-keln-inert-params": "provider,transforms",
    "x-ratelimit-limit-requests": "100",
    "x-ratelimit-remaining-requests": "199",
    "x-ratelimit-reset-requests": "1",
}


async def test_with_raw_response_gives_the_headers_and_parse_gives_the_answer():
    seen: list[httpx2.Request] = []
    answers = [ok(COMPLETION, **SERVED), ok(COMPLETION, **SERVED)]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        raw = await client.chat.completions.with_raw_response.create(model="m", messages=MESSAGES, service_tier="lite")
        plain = await client.chat.completions.create(model="m", messages=MESSAGES)
    assert isinstance(raw, RawResponse)
    assert {h: raw.headers[h] for h in SERVED} == SERVED
    assert (raw.status_code, raw.request_id) == (200, "req-ok")
    assert raw.http_response.headers is raw.headers
    completion = raw.parse()
    assert isinstance(completion, KelnObject)
    assert completion == plain == COMPLETION
    assert completion._request_id == "req-ok"
    assert body_of(seen[0])["service_tier"] == "lite"


LITE = {"x-keln-mode": "lite"}
DRAWN = {"created": 1, "data": [{"b64_json": "iVBORw=="}]}
VECTORS = {"object": "list", "model": "m", "usage": {"prompt_tokens": 1, "total_tokens": 1},
           "data": [{"object": "embedding", "index": 0, "embedding": "AACAPwAAAEA="}]}
RAW_CALLS = [
    ("responses", lambda: ok({"id": "resp_1", "object": "response", "status": "completed", "output": []}, **LITE),
     lambda c: c.responses.with_raw_response.create(model="m", input="hi")),
    ("embeddings", lambda: ok(VECTORS, **LITE), lambda c: c.embeddings.with_raw_response.create(model="m", input="x")),
    ("rerank", lambda: ok({"object": "rerank", "model": "m", "results": []}, **LITE),
     lambda c: c.rerank.with_raw_response.create(model="m", query="q", documents=["d"])),
    ("decisions", lambda: ok({"model": "m", "answers": {}}, **LITE),
     lambda c: c.decisions.with_raw_response.create(model="m", state="s", questions={})),
    ("a text transcription", lambda: httpx2.Response(200, content=b"Hello.", headers=LITE),
     lambda c: c.audio.transcriptions.with_raw_response.create(model="m", file=b"RIFF", response_format="text")),
    ("speech", lambda: httpx2.Response(200, content=b"\xff\xfb", headers={"content-type": "audio/mpeg", **LITE}),
     lambda c: c.audio.speech.with_raw_response.create(model="m", input="Hi.")),
    ("an image", lambda: ok(DRAWN, **LITE), lambda c: c.images.with_raw_response.generate(model="m", prompt="p")),
    ("an image edit", lambda: ok(DRAWN, **LITE),
     lambda c: c.images.with_raw_response.edit(model="m", image=b"\x89PNG", prompt="p")),
    ("the model list", lambda: ok({"object": "list", "data": []}, **LITE), lambda c: c.models.with_raw_response.list()),
    ("a web search", lambda: ok({"id": "w1", "object": "web.search", "query": "q", "results": [], "usage": {}}, **LITE),
     lambda c: c.web.with_raw_response.search("q")),
    ("a web fetch", lambda: ok({"id": "w2", "object": "web.fetch", "results": [], "failed": [], "usage": {}}, **LITE),
     lambda c: c.web.with_raw_response.fetch("https://a.com")),
]


@pytest.mark.parametrize(("name", "answer", "call"), RAW_CALLS, ids=[c[0] for c in RAW_CALLS])
async def test_with_raw_response_works_on_every_call_on_the_api(name, answer, call):
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [answer()])) as client:
        raw = await call(client)
    assert raw.headers["x-keln-mode"] == "lite", name
    assert raw.parse() is not None


async def test_with_raw_response_decodes_embeddings_and_reads_speech_as_the_plain_call_does():
    headers = {"content-type": "audio/mpeg", "x-keln-usage-cost": "0.001"}
    spoken = httpx2.Response(200, content=b"\xff\xfb", headers=headers)
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [ok(VECTORS), spoken])) as client:
        vectors = (await client.embeddings.with_raw_response.create(model="m", input="x")).parse()
        audio = (await client.audio.speech.with_raw_response.create(model="m", input="Hi.")).parse()
    assert vectors.data[0].embedding == [1.0, 2.0]
    assert isinstance(audio, SpeechAudio)
    assert audio.usage.cost == 0.001


async def test_with_raw_response_streams_and_parse_is_the_stream():
    answer = httpx2.Response(200, stream=Chunks(sse(chunk("Hi"), chunk(finish="stop"))),
                             headers={"content-type": "text/event-stream", **SERVED})
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [answer])) as client:
        raw = await client.chat.completions.with_raw_response.create(model="m", messages=MESSAGES, stream=True)
        assert {h: raw.headers[h] for h in SERVED} == SERVED
        stream = raw.parse()
        assert isinstance(stream, AsyncStream)
        assert raw.http_response is stream.response
        assert [c.choices[0].delta.content for c in await collect(stream)] == ["Hi", None]


async def test_with_raw_response_gives_the_response_the_answer_came_in_after_a_retry():
    answers = [error(503), ok(COMPLETION, **LITE)]
    async with AsyncKeln(api_key=KEY, transport=stand_in([], answers)) as client:
        raw = await client.chat.completions.with_raw_response.create(model="m", messages=MESSAGES)
    assert (raw.status_code, raw.headers["x-keln-mode"], raw.parse().id) == (200, "lite", "chatcmpl-1")


async def test_with_raw_response_raises_the_failure_and_leaves_nothing_to_capture_after():
    answers = [error(400, "model_not_found"), ok(COMPLETION)]
    async with AsyncKeln(api_key=KEY, transport=stand_in([], answers)) as client:
        with pytest.raises(BadRequestError):
            await client.chat.completions.with_raw_response.create(model="m", messages=MESSAGES)
        assert captured_responses.get() is None
        await client.chat.completions.create(model="m", messages=MESSAGES)
        assert captured_responses.get() is None


async def test_with_raw_response_offers_only_the_calls():
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [])) as client:
        for name in ("_http", "nope"):
            with pytest.raises(AttributeError):
                getattr(client.chat.completions.with_raw_response, name)


async def test_a_plain_bool_stream_and_a_plain_str_format_each_have_an_overload():
    """A type checker matches `stream=flag`, with `flag` a bool, and `response_format=fmt`, with `fmt` a str, to an
    overload that answers either kind."""
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [])) as client:
        calls = [client.chat.completions.create, client.responses.create, client.images.generate, client.images.edit]
        for call in calls:
            general = [o for o in get_overloads(call) if o.__annotations__["stream"] == "bool"]
            assert len(general) == 1, call.__qualname__
            assert general[0].__annotations__["return"] == "KelnObject | AsyncStream", call.__qualname__
        transcribe = client.audio.transcriptions.create
        general = [o for o in get_overloads(transcribe) if o.__annotations__["response_format"] == "str | None"]
        assert len(general) == 1 and general[0].__annotations__["return"] == "KelnObject | str"


# ---------------------------------------------------------------- Keln's request fields


async def test_keln_fields_go_in_the_body_an_empty_web_search_options_too():
    seen: list[httpx2.Request] = []
    answers = [ok(COMPLETION), ok({"id": "resp_1", "object": "response", "status": "completed", "output": []})]
    limits = {"include_events": True, "max_tool_calls": 5, "timeout_ms": 60000, "max_output_length": 4096}
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        await client.chat.completions.create(
            model="m",
            messages=MESSAGES,
            reasoning_effort="none",
            service_tier="lite",
            web_search_options={},
            code_execution=limits,
        )
        await client.responses.create(model="m", input="hi", reasoning={"effort": "high"}, service_tier="standard")
    assert body_of(seen[0]) == {
        "model": "m",
        "messages": MESSAGES,
        "reasoning_effort": "none",
        "service_tier": "lite",
        "web_search_options": {},
        "code_execution": limits,
    }
    assert body_of(seen[1]) == {
        "model": "m",
        "input": "hi",
        "reasoning": {"effort": "high"},
        "service_tier": "standard",
    }


async def test_keln_fields_left_out_are_not_sent():
    seen: list[httpx2.Request] = []
    answers = [ok(COMPLETION), ok({"id": "resp_1", "object": "response", "status": "completed", "output": []})]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        await client.chat.completions.create(model="m", messages=MESSAGES)
        await client.responses.create(model="m", input="hi")
    assert body_of(seen[0]) == {"model": "m", "messages": MESSAGES}
    assert body_of(seen[1]) == {"model": "m", "input": "hi"}


async def test_the_answer_reads_the_mode_and_the_usage_counters():
    usage = {**COMPLETION["usage"], "web_search_requests": 2, "code_execution_seconds": 31}
    answer = {**COMPLETION, "service_tier": "lite", "usage": usage}
    async with AsyncKeln(api_key=KEY, transport=stand_in([], [ok(answer)])) as client:
        completion = await client.chat.completions.create(model="m", messages=MESSAGES)
    assert (completion.service_tier, completion.usage.web_search_requests, completion.usage.code_execution_seconds) == (
        "lite",
        2,
        31,
    )
