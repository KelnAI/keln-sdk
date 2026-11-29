import { ApiPromise } from './api-promise.js';
import type { Api, ApiCallOptions } from './api.js';
import type { CallOptions } from './types.js';

export type WebResult = {
  url: string;
  title: string;
  content: string;
  /** The page's date, when the search engine has one. A fetched page has none. */
  published?: string;
};

export type WebUsage = {
  /** What the call billed, in USD. */
  cost: number;
  searches?: number;
  fetches?: number;
};

export type WebSearchResult = { id: string; object: 'web.search'; query: string; results: WebResult[]; usage: WebUsage };

/** The pages read, and the URLs in `failed` that gave nothing. A call where every URL failed bills nothing. */
export type WebFetchResult = { id: string; object: 'web.fetch'; results: WebResult[]; failed: string[]; usage: WebUsage };

/** What every web call takes, besides its own options. */
type WebCallOptions = CallOptions & {
  /** Milliseconds the call may take in all, retries and waits included. Past it, `KelnTimeoutError`. Default: no limit. */
  timeout?: number;
};

export type WebSearchOptions = WebCallOptions & {
  /** 1 to 20. Default 10. */
  maxResults?: number;
  /** Keep results to these sites. */
  allowedDomains?: string[];
  /** Remove these sites. */
  blockedDomains?: string[];
  /** Keep only pages the search engine read within this many hours, for data that changes. It returns fewer results. */
  maxAgeHours?: number;
};

export type WebFetchOptions = WebCallOptions & {
  /** Return the passages most relevant to this instead of each page's start. */
  query?: string;
  /** Cut each page to this many characters. */
  maxChars?: number;
};

/** The call options of a web call. */
function callOf(operation: string, json: unknown, options: WebCallOptions): ApiCallOptions {
  return {
    operation,
    json,
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.timeout !== undefined && { timeout: options.timeout }),
  };
}

/**
 * `keln.web`: search and page reading, with no model involved. Each call is billed on its own. Both are sent again
 * on a retryable failure, take a `signal` and a `timeout`, and return an `ApiPromise`: `withResponse()` gives the
 * answer's headers too.
 */
export class Web {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /** Ranked results for `query`. */
  search(query: string, options: WebSearchOptions = {}): ApiPromise<WebSearchResult> {
    const { maxResults, allowedDomains, blockedDomains, maxAgeHours } = options;
    const json = {
      query,
      ...(maxResults !== undefined && { max_results: maxResults }),
      ...(allowedDomains !== undefined && { allowed_domains: allowedDomains }),
      ...(blockedDomains !== undefined && { blocked_domains: blockedDomains }),
      ...(maxAgeHours !== undefined && { max_age_hours: maxAgeHours }),
    };
    return new ApiPromise(this.#api.apiJson<WebSearchResult>('/v1/web/search', callOf('web search', json, options)));
  }

  /** Up to 5 pages as clean text. A URL that gives nothing is in `failed`, and is no error. */
  fetch(urls: string | string[], options: WebFetchOptions = {}): ApiPromise<WebFetchResult> {
    const { query, maxChars } = options;
    const json = {
      urls: typeof urls === 'string' ? [urls] : urls,
      ...(query !== undefined && { query }),
      ...(maxChars !== undefined && { max_chars: maxChars }),
    };
    return new ApiPromise(this.#api.apiJson<WebFetchResult>('/v1/web/fetch', callOf('web fetch', json, options)));
  }
}
