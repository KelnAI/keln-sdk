"""`keln.web`, against a stand-in for api.keln.ai. scripts/unasync.py turns this file into its sync twin."""

from __future__ import annotations

import json

import httpx2
import pytest

from keln import AsyncKeln, KelnApiError, WebFetchResult, WebSearchResult

KEY = "kn-test-key"
SEARCH = {
    "id": "req_1",
    "object": "web.search",
    "query": "gpu prices",
    "results": [
        {"url": "https://a.com", "title": "A", "content": "x", "published": "Fri, 06 Nov 2026 10:00:00 GMT"},
        {"url": "https://b.com", "title": "B", "content": "y"},
    ],
    "usage": {"searches": 1, "cost": 0.01},
}
FETCH = {
    "id": "req_2",
    "object": "web.fetch",
    "results": [{"url": "https://a.com", "title": "a.com", "content": "# Page"}],
    "failed": ["https://b.com"],
    "usage": {"fetches": 1, "cost": 0.01},
}


def stand_in(seen: list[httpx2.Request], answers: list[httpx2.Response]) -> httpx2.MockTransport:
    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        return answers.pop(0)

    return httpx2.MockTransport(handler)


async def test_search_posts_to_the_api_address_with_the_key():
    seen: list[httpx2.Request] = []
    transport = stand_in(seen, [httpx2.Response(200, json=SEARCH)])
    async with AsyncKeln(api_key=KEY, transport=transport) as client:
        result = await client.web.search("gpu prices")
    assert isinstance(result, WebSearchResult)
    assert str(seen[0].url) == "https://api.keln.ai/v1/web/search"
    assert seen[0].headers["authorization"] == f"Bearer {KEY}"
    assert json.loads(seen[0].content) == {"query": "gpu prices"}
    assert [r.url for r in result.results] == ["https://a.com", "https://b.com"]
    assert result.results[0].published == "Fri, 06 Nov 2026 10:00:00 GMT"
    assert result.results[1].published is None
    assert (result.usage.searches, result.usage.cost) == (1, 0.01)
    assert result.raw == SEARCH


async def test_search_sends_only_the_options_it_was_given():
    seen: list[httpx2.Request] = []
    transport = stand_in(seen, [httpx2.Response(200, json=SEARCH)])
    async with AsyncKeln(api_key=KEY, transport=transport) as client:
        await client.web.search(
            "q", max_results=3, allowed_domains=("a.com",), blocked_domains=["b.com"], max_age_hours=24
        )
    assert json.loads(seen[0].content) == {
        "query": "q",
        "max_results": 3,
        "allowed_domains": ["a.com"],
        "blocked_domains": ["b.com"],
        "max_age_hours": 24,
    }


async def test_fetch_takes_one_url_or_several_and_names_what_failed():
    seen: list[httpx2.Request] = []
    transport = stand_in(seen, [httpx2.Response(200, json=FETCH), httpx2.Response(200, json=FETCH)])
    async with AsyncKeln(api_key=KEY, transport=transport) as client:
        one = await client.web.fetch("https://a.com")
        await client.web.fetch(["https://a.com", "https://b.com"], query="pricing", max_chars=1000)
    assert isinstance(one, WebFetchResult)
    assert json.loads(seen[0].content) == {"urls": ["https://a.com"]}
    assert json.loads(seen[1].content) == {
        "urls": ["https://a.com", "https://b.com"],
        "query": "pricing",
        "max_chars": 1000,
    }
    assert one.results[0].content == "# Page"
    assert one.failed == ["https://b.com"]
    assert (one.usage.fetches, one.usage.searches) == (1, None)


async def test_the_api_address_comes_from_the_argument_or_the_environment(monkeypatch):
    seen: list[httpx2.Request] = []
    monkeypatch.setenv("KELN_API_URL", "https://env.example/")
    answers = [httpx2.Response(200, json=SEARCH), httpx2.Response(200, json=SEARCH)]
    async with AsyncKeln(api_key=KEY, transport=stand_in(seen, answers)) as client:
        await client.web.search("q")
    async with AsyncKeln(api_key=KEY, api_url="https://arg.example", transport=stand_in(seen, answers)) as client:
        await client.web.search("q")
    assert [str(r.url) for r in seen] == ["https://env.example/v1/web/search", "https://arg.example/v1/web/search"]


async def test_a_named_refusal_raises_with_its_code():
    body = {"error": {"message": "unknown field `topic`", "type": "invalid_request_error", "code": "invalid_request"}}
    transport = stand_in([], [httpx2.Response(400, json=body)])
    async with AsyncKeln(api_key=KEY, transport=transport) as client:
        with pytest.raises(KelnApiError) as e:
            await client.web.search("q")
    assert e.value.code == "invalid_request"
    assert e.value.status == 400


async def test_a_busy_engine_is_tried_again():
    busy = {"error": {"message": "Web search is unavailable right now.", "code": "web_unavailable"}}
    seen: list[httpx2.Request] = []
    transport = stand_in(seen, [httpx2.Response(503, json=busy), httpx2.Response(200, json=SEARCH)])
    async with AsyncKeln(api_key=KEY, transport=transport) as client:
        result = await client.web.search("q")
    assert len(seen) == 2
    assert result.id == "req_1"
