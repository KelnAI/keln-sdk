"""The event-stream decoder, fed the way a network feeds it."""

from __future__ import annotations

import time

import pytest

from keln._models import decode_event
from keln._sse import ServerSentEvent, SseDecoder

STREAM = (
    b": ping\n\n"
    b'id: 1\nevent: started\ndata: {"command_id":"cmd_x","pid":41}\n\n'
    b'id: 2\nevent: stdout\ndata: {"data":"aGk=","ts":5}\n\n'
    b'event: error\ndata: {"error":{}}\n\n'
)
EVENTS = [
    ServerSentEvent("started", '{"command_id":"cmd_x","pid":41}', "1"),
    ServerSentEvent("stdout", '{"data":"aGk=","ts":5}', "2"),
    ServerSentEvent("error", '{"error":{}}', None),
]


def feed(*chunks: bytes) -> list[ServerSentEvent]:
    decoder = SseDecoder()
    return [event for chunk in chunks for event in decoder.feed(chunk)]


def test_a_whole_stream_in_one_chunk():
    assert feed(STREAM) == EVENTS


def test_one_byte_at_a_time():
    assert feed(*(STREAM[i:i + 1] for i in range(len(STREAM)))) == EVENTS


@pytest.mark.parametrize("cut", range(1, len(STREAM)))
def test_a_chunk_boundary_anywhere(cut):
    assert feed(STREAM[:cut], STREAM[cut:]) == EVENTS


def test_crlf_line_ends():
    assert feed(STREAM.replace(b"\n", b"\r\n")) == EVENTS


def test_multi_line_data_joins_with_a_newline():
    assert feed(b"event: x\ndata: one\ndata: two\n\n") == [ServerSentEvent("x", "one\ntwo", None)]


def test_a_value_with_no_space_after_the_colon():
    assert feed(b"id:7\nevent:x\ndata:y\n\n") == [ServerSentEvent("x", "y", "7")]


def test_only_one_leading_space_is_dropped():
    assert feed(b"data:  two spaces\n\n") == [ServerSentEvent("message", " two spaces", None)]


def test_an_event_with_no_name_is_a_message():
    assert feed(b"data: x\n\n") == [ServerSentEvent("message", "x", None)]


def test_a_blank_line_with_nothing_before_it_dispatches_nothing():
    assert feed(b"\n\n: comment\n\n") == []


def test_unknown_fields_are_ignored():
    assert feed(b"retry: 5\nfuture: y\nevent: x\ndata: z\n\n") == [ServerSentEvent("x", "z", None)]


def test_an_id_holding_nul_is_ignored():
    assert feed(b"id: a\0b\nevent: x\ndata: z\n\n") == [ServerSentEvent("x", "z", None)]


def test_an_id_applies_to_its_own_event_only():
    events = feed(b"id: 1\nevent: a\ndata: x\n\nevent: b\ndata: y\n\n")
    assert [e.id for e in events] == ["1", None]


def test_an_event_cut_off_by_a_drop_is_never_dispatched():
    assert feed(b'id: 9\nevent: stdout\ndata: {"da') == []
    assert feed(b'id: 9\nevent: stdout\ndata: {"data":"aGk="}\n') == []


def test_a_unicode_line_separator_inside_data_stays_data():
    assert feed("data: a b\x85c\n\n".encode()) == [ServerSentEvent("message", "a b\x85c", None)]


def test_invalid_utf8_never_raises():
    assert feed(b"data: \xff\n\n") == [ServerSentEvent("message", "�", None)]


def test_a_long_line_in_many_small_chunks_costs_time_in_proportion_to_its_bytes():
    """A picture's base64 arrives on one `data:` line, over many network reads: the decoder must not join the line
    again at every read."""
    picture = b"A" * (8 * 1024 * 1024)
    stream = b"event: image_generation.completed\ndata: " + picture + b"\n\n"
    chunks = [stream[i:i + 2048] for i in range(0, len(stream), 2048)]
    decoder = SseDecoder()
    start = time.perf_counter()
    events = [event for chunk in chunks for event in decoder.feed(chunk)]
    took = time.perf_counter() - start
    assert len(events) == 1 and events[0].data == picture.decode()
    assert took < 1.0, f"{took:.2f} s for 8 MiB in 2 KiB chunks"


def test_decoded_events_carry_their_fields():
    started, out, error = [decode_event(e) for e in EVENTS]
    assert (started.type, started.id, started.command_id, started.pid) == ("started", "1", "cmd_x", 41)
    assert (out.type, out.data, out.ts) == ("stdout", b"hi", 5)
    assert (error.type, error.id) == ("error", None)


def test_output_bytes_that_are_not_utf8_survive_the_event():
    event = decode_event(ServerSentEvent("stdout", '{"data":"/w=="}', "2"))
    assert event.data == b"\xff"


def test_an_exit_event_with_no_code():
    event = decode_event(ServerSentEvent("exit", '{"exit_code":null,"signal":9,"oom_killed":false}', "3"))
    assert (event.exit_code, event.signal, event.oom_killed) == (None, 9, False)
