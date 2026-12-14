# FreeLLMAPI

`pi-web-access` speaks to a [FreeLLMAPI](https://github.com/emmgmm/FreeLLMAPI) gateway's dedicated search API as a first-class provider named `freellmapi`. It is not a generic custom-search endpoint: the provider uses the gateway's engine catalog, engine selection, news topic and optional generated answers, and lets the gateway run its own engine failover.

## Configuration

Config lives in `web-search.json` (see the README's [Configuration](../README.md#configuration) section for its path).

```json
{
  "provider": "freellmapi",
  "freellmapiBaseUrl": "http://localhost:3001/v1",
  "freellmapiApiKey": "$FREELLMAPI_API_KEY",
  "freellmapiEngine": "tavily-search",
  "freellmapiTopic": "general",
  "freellmapiIncludeAnswer": false
}
```

| Field | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `freellmapiBaseUrl` | `FREELLMAPI_BASE_URL` | `http://localhost:3001/v1` | The gateway's `/v1` root. `POST {base}/search` and `GET {base}/search/engines` are derived from it. HTTPS is required except for loopback hosts, and the URL may not carry credentials, a query string, or a fragment |
| `freellmapiApiKey` | `FREELLMAPI_API_KEY` | — | The gateway's unified key. Also accepts the shared credential-source syntax (`$VAR`, `!command`) |
| `freellmapiEngine` | — | — | Optional engine id used when a call does not name one. Omit it to use the gateway's automatic routing |
| `freellmapiTopic` | — | `general` | Optional `general` or `news` default |
| `freellmapiIncludeAnswer` | — | `false` | Ask engines that support it for a short generated answer |

`provider: "freellmapi"` is optional. It makes FreeLLMAPI the default provider; without it, select the provider per call.

FreeLLMAPI is explicit-only. `auto` and `provider: "all"` never choose it, because the gateway already runs its own engine failover and a search there can consume the quota of the engines configured in it. It can be the configured default (`provider`/`searchProvider`) or appear in `searchRouting.providers`.

## Authentication

Every request sends `Authorization: Bearer <unified-api-key>` and `Content-Type: application/json`. The key is never placed in a URL or query string. Cross-origin API redirects are followed without the `Authorization` header, and the key is redacted from error messages and activity entries.

## Automatic gateway routing

When no engine is named (no `engine` argument and no `freellmapiEngine`), the request omits the `engine` field entirely. FreeLLMAPI selects an engine and fails over on its own, so one provider call is one HTTP request; this provider never fans out into per-engine requests.

```typescript
web_search({ query: "latest Node.js LTS release", provider: "freellmapi" })
```

## Engine discovery

`GET {base}/search/engines` returns the gateway's enabled engines:

```json
{ "object": "list", "data": [{ "id": "tavily-search", "object": "search_engine", "provider": "tavily", "name": "Tavily", "available": true }] }
```

Ask for the catalog with `engine: "list"`, which returns the ids with their provider, name and availability, and performs no search:

```typescript
web_search({ provider: "freellmapi", engine: "list" })
```

Discovery results are cached for 60 seconds per base URL. An explicit `engine: "list"` always refreshes, and a pinned engine that the cache does not know triggers one refresh before it is rejected, so changes on the gateway are picked up without restarting Pi. Nothing about the catalog is hardcoded.

## Engine selection

Send an engine id as `engine` to pin it:

```typescript
web_search({ query: "quarterly results", provider: "freellmapi", engine: "exa-search" })
```

The id is validated against the catalog. An id the catalog does not know, or one reported as `available: false`, fails with the list of usable ids; the request is never silently retried on another engine or on automatic routing. When the catalog itself cannot be fetched (for example the gateway does not answer the discovery call), the id is passed through and the gateway's own error is reported, so a discovery failure never blocks a search.

## General and news search

`topic` selects `general` (the default) or `news`:

```typescript
web_search({ query: "semiconductor export rules", provider: "freellmapi", topic: "news" })
```

The `topic` argument exists for FreeLLMAPI and is ignored by other providers (Exa exposes a comparable choice through `category`).

## Generated answers

`include_answer` is sent only when `freellmapiIncludeAnswer` is `true`. Engines that support it (Tavily, Linkup, …) then return an `answer`, which is returned above the source list. Sources are always kept: the answer is never substituted for attributed links.

## Results

Each entry of `{ query, results, provider, engine }` maps to the normalized search result:

| FreeLLMAPI | Normalized |
| --- | --- |
| `title` | `title` (falls back to `Source N` when empty) |
| `url` | `url` (only `http:`/`https:` URLs are kept) |
| `content` | `snippet` (whitespace collapsed, capped at 2,000 characters) |
| `score` | `score`, when the engine returns one |

The response's `provider` and `engine` are reported on a trailing `Engine: <provider> / <engine>` line of the answer, so an agent can tell which engine served a search without re-querying.

## Routing and fallback

`freellmapi` participates in the existing routing:

- `provider: "freellmapi"` and `provider: ["brave", "freellmapi"]` work like any other name.
- `searchProvider` / `provider` can make it the configured default.
- `searchRouting.providers` can place it in an ordered fallback list, and `searchRouting.fallbackOn` decides which failures move on.

Failures are classified by the shared router: `401`/`403` are authentication errors, `429` a quota failure, `5xx` and timeouts are transient, a rejected engine id or malformed request is `invalid-request`. A FreeLLMAPI failure never affects another provider, and the search deadline and cancellation are shared with the rest of `pi-web-access`.

## Limitations

- FreeLLMAPI exposes no recency and no domain parameter on `/v1/search`, so `recencyFilter` is not sent and `domainFilter` is applied to the returned results locally; a filtered search can therefore return fewer results than requested.
- `max_results` is capped at 20 by the gateway.
- Generated answers depend on the engine that served the search; many engines return none even when `include_answer` is set.
- Engine metadata (`provider`, `engine`) is textual in the answer, not part of the stored structured result shape.
- The optional Google Search grounding path (an OpenAI-compatible chat completion with a `google_search` function tool on a Gemini model) is **not** exposed. It returns model prose plus grounding chunks, not a citable URL list with snippets, so surfacing it as search results would either lose source attribution or duplicate the Gemini provider. Use `provider: "gemini"` for grounded Gemini answers.
- Discovery, engine validation and results are tested against mocked gateway responses; a live gateway is required for end-to-end verification.

## Tests

`test/freellmapi-provider.test.mjs` covers automatic routing, explicit engine selection, discovery and caching, unavailable and unknown engines, news search, generated answers, result normalization, empty results, malformed responses, authentication failures, rate limits, gateway outages, timeouts, cancellation, fallback inside `searchRouting`, base-URL/config validation and credential redaction. All responses are mocked; no gateway is needed.
