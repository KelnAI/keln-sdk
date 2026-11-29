"""Web search and page reading, with no model involved."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from .._models import WebFetchResult, WebSearchResult
from .http import AsyncHttp
from .raw import AsyncApiResource


class AsyncWeb(AsyncApiResource):
    """`keln.web`. Each call is billed on its own, at the published price per search or fetch.

    Both calls are sent again on a retryable failure. `with_raw_response` gives each answer's HTTP headers too.
    """

    def __init__(self, http: AsyncHttp) -> None:
        self._http = http

    async def search(
        self,
        query: str,
        *,
        max_results: int | None = None,
        allowed_domains: Sequence[str] | None = None,
        blocked_domains: Sequence[str] | None = None,
        max_age_hours: int | None = None,
        timeout: float | None = None,
    ) -> WebSearchResult:
        """Ranked results for `query`.

        `max_results` is 1 to 20, default 10. `allowed_domains` keeps results to those sites, and `blocked_domains`
        removes sites. `max_age_hours` keeps only pages the search engine read within that many hours, for data that
        changes: it returns fewer results.
        """
        body: dict[str, Any] = {"query": query}
        if max_results is not None:
            body["max_results"] = max_results
        if allowed_domains is not None:
            body["allowed_domains"] = list(allowed_domains)
        if blocked_domains is not None:
            body["blocked_domains"] = list(blocked_domains)
        if max_age_hours is not None:
            body["max_age_hours"] = max_age_hours
        raw = await self._http.api_json("web search", "POST", "/v1/web/search", json=body, timeout=timeout)
        return WebSearchResult.from_api(raw.to_dict())

    async def fetch(
        self,
        urls: str | Sequence[str],
        *,
        query: str | None = None,
        max_chars: int | None = None,
        timeout: float | None = None,
    ) -> WebFetchResult:
        """Up to 5 pages as clean text. `query` returns the passages most relevant to it instead of each page's start.
        `max_chars` cuts each page. A URL that gives nothing is in `failed`, and is no error."""
        body: dict[str, Any] = {"urls": [urls] if isinstance(urls, str) else list(urls)}
        if query is not None:
            body["query"] = query
        if max_chars is not None:
            body["max_chars"] = max_chars
        raw = await self._http.api_json("web fetch", "POST", "/v1/web/fetch", json=body, timeout=timeout)
        return WebFetchResult.from_api(raw.to_dict())
