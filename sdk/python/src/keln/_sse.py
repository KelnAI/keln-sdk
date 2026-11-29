"""The event-stream rules the API needs: `id`, `event`, multi-line `data`, comments, blank-line dispatch."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass
class ServerSentEvent:
    event: str
    data: str
    id: str | None


class SseDecoder:
    """Fed bytes as they arrive. An event a dropped stream cut short is never dispatched, so a reattach delivers it.

    The work grows with the bytes fed, however long a line is: a line that spans many chunks, such as a picture's
    base64 on one `data:` line, is kept in pieces and joined once, when its newline arrives."""

    def __init__(self) -> None:
        self._pieces: list[bytes] = []
        self._event: str | None = None
        self._data: list[str] = []
        self._id: str | None = None

    def feed(self, chunk: bytes) -> list[ServerSentEvent]:
        events: list[ServerSentEvent] = []
        start = 0
        while (end := chunk.find(b"\n", start)) >= 0:
            if self._pieces:
                self._pieces.append(chunk[start:end])
                raw = b"".join(self._pieces)
                self._pieces = []
            else:
                raw = chunk[start:end]
            self._line(raw, events)
            start = end + 1
        if start < len(chunk):
            self._pieces.append(chunk[start:])
        return events

    def _line(self, raw: bytes, events: list[ServerSentEvent]) -> None:
        line = raw.rstrip(b"\r").decode("utf-8", errors="replace")
        if line == "":
            if self._event is not None or self._data:
                events.append(ServerSentEvent(self._event or "message", "\n".join(self._data), self._id))
            self._event, self._data, self._id = None, [], None
            return
        # a comment, the `: ping` the API sends while a stream is idle, names no field and sets nothing
        name, _, value = line.partition(":")
        value = value.removeprefix(" ")
        if name == "event":
            self._event = value
        elif name == "data":
            self._data.append(value)
        elif name == "id" and "\0" not in value:
            self._id = value
