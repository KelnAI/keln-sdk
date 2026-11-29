"""The answer objects, read the same way on every machine."""

from __future__ import annotations

import base64
import struct

import pytest

import keln._models
from keln._models import KelnObject, decode_base64_embeddings

FLOATS = [0.25, -1.5, 3.0, 1e-7]
LITTLE_ENDIAN = base64.b64encode(struct.pack("<4f", *FLOATS)).decode()


def test_a_name_that_is_a_dict_method_reads_the_method_by_attribute_and_the_value_by_key():
    decision = KelnObject.construct({"answers": {"update": {"type": "noul", "noul": 0.9}, "refund": {"noul": 0.1}}})
    assert decision.answers["update"] == {"type": "noul", "noul": 0.9}, "key access always works"
    assert callable(decision.answers.update), "by attribute, `update` is the dict's own method"
    assert decision.answers.refund.noul == 0.1


def test_embeddings_decode_as_little_endian_floats():
    answer = KelnObject.construct({"data": [{"embedding": LITTLE_ENDIAN}]})
    assert decode_base64_embeddings(answer)["data"][0]["embedding"] == pytest.approx(FLOATS)


def test_embeddings_decode_the_same_on_a_big_endian_machine(monkeypatch):
    """Decoding in the machine's own byte order reads these bytes backwards on a big-endian machine. The stand-in
    below is what `array.array("f", data)` answers there."""

    class BigEndianArray:
        def __init__(self, typecode: str, data: bytes) -> None:
            self.values = struct.unpack(f">{len(data) // 4}{typecode}", data)

        def tolist(self) -> list[float]:
            return list(self.values)

    monkeypatch.setattr(keln._models, "array", type("array", (), {"array": BigEndianArray}), raising=False)
    answer = KelnObject.construct({"data": [{"embedding": LITTLE_ENDIAN}]})
    assert decode_base64_embeddings(answer)["data"][0]["embedding"] == pytest.approx(FLOATS)
