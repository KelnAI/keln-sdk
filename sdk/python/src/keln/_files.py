# Portions adapted from openai-python (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
"""Uploads: what a call's `file` may be, and the multipart form it travels in (`keln.audio.transcriptions`,
`keln.images.edit`).

A file is bytes, a binary file object, a path, or a (filename, content[, content type]) tuple. It is read into memory
once, so a retry sends the same bytes. One file goes as a part named for its field, and a list of files as one
`name[]` part each. The text fields go beside them: a list as repeated `name[]` fields and a mapping as `name[key]`
fields. A file can also go as a base64 data URL, for the JSON form of an image edit.
"""

from __future__ import annotations

import base64
import io
import mimetypes
import os
import pathlib
from collections.abc import Mapping
from typing import IO, Any

FileContent = IO[bytes] | bytes | os.PathLike[str]
FileTypes = (
    FileContent
    | tuple[str | None, FileContent]
    | tuple[str | None, FileContent, str | None]
    | tuple[str | None, FileContent, str | None, Mapping[str, str]]
)
# A file as it is sent: (filename, bytes, content type).
Upload = tuple[str | None, bytes, str | None]


def is_file_content(obj: object) -> bool:
    return isinstance(obj, (bytes, io.IOBase, os.PathLike))


def is_file(obj: object) -> bool:
    """Whether `obj` is a file to upload: file content, or a (filename, content[, content type]) tuple."""
    return is_file_content(obj) or isinstance(obj, tuple)


def read_file_content(file: FileContent) -> bytes:
    if isinstance(file, os.PathLike):
        return pathlib.Path(file).read_bytes()
    if isinstance(file, bytes):
        return file
    return file.read()


def to_upload(file: FileTypes) -> Upload:
    """A call's `file` as (filename, bytes, content type): a path is read and named by its last part, a file object
    is read and named by its `name`, and a tuple is (filename, content[, content type])."""
    if is_file_content(file):
        if isinstance(file, os.PathLike):
            path = pathlib.Path(file)
            return path.name, path.read_bytes(), None
        if isinstance(file, bytes):
            return None, file, None
        name = getattr(file, "name", None)
        return (os.path.basename(name) if isinstance(name, str) else None), file.read(), None
    if isinstance(file, tuple) and 2 <= len(file) <= 4:
        return file[0], read_file_content(file[1]), (file[2] if len(file) > 2 else None)
    raise TypeError(
        f"A file is bytes, a binary file object, a path, or a (filename, content[, content type]) tuple, "
        f"not {type(file).__name__}"
    )


def _primitive(value: Any) -> str:
    if value is True:
        return "true"
    if value is False:
        return "false"
    return str(value)


def form_fields(data: Mapping[str, Any]) -> list[tuple[str, str]]:
    """The form's text fields: a list as repeated `name[]` fields, a mapping as `name[key]` fields, a bool as `true`
    or `false`, and None left out."""

    def item(key: str, value: Any) -> list[tuple[str, str]]:
        if isinstance(value, Mapping):
            return [pair for sub, v in value.items() for pair in item(f"{key}[{sub}]", v)]
        if isinstance(value, (list, tuple)):
            return [pair for v in value for pair in item(f"{key}[]", v)]
        if value is None:
            return []
        return [(key, _primitive(value))]

    return [pair for key, value in data.items() for pair in item(key, value)]


def multipart(fields: list[tuple[str, str]], files: list[tuple[str, Upload]]) -> dict[str, Any]:
    """A multipart body, as the HTTP library's `data` and `files`: `fields` as text parts, then each file as a part
    named for its field. An unnamed file is called `upload`, and a file without a content type gets the HTTP library's
    guess from its name."""
    data: dict[str, list[str]] = {}
    for key, value in fields:
        data.setdefault(key, []).append(value)
    parts = [
        (field, (name or "upload", content, content_type) if content_type else (name or "upload", content))
        for field, (name, content, content_type) in files
    ]
    return {"data": data, "files": parts}


def data_url(upload: Upload) -> str:
    """A file as a base64 data URL, typed as its multipart part would be: the content type it was given, else the one
    its name suggests, else `application/octet-stream`. The API reads an image's real type from its bytes."""
    name, content, content_type = upload
    kind = content_type or (mimetypes.guess_type(name)[0] if name else None) or "application/octet-stream"
    return f"data:{kind};base64,{base64.b64encode(content).decode('ascii')}"
