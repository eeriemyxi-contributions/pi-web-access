import { existsSync, readFileSync } from "node:fs";
import { activityMonitor } from "./activity.ts";
import { hasCredentialSource, redactCredential, resolveCredential } from "./credential-source.ts";
import { applyDomainFilter } from "./domain-filter-normalization.ts";
import type { SearchOptions, SearchResult, SearchResponse } from "./perplexity.ts";
import { formatSearchResultsAsAnswer } from "./search-answer-formatting.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";
import { fetchWithCredentialRedirects, getWebSearchConfigPath, resolveApiBaseUrl } from "./utils.ts";

// FreeLLMAPI gateway: one OpenAI-compatible-style `/v1` root that also serves a
// dedicated search API. `POST {base}/search` routes the query over the
// gateway's enabled search engines and returns `{ query, answer?, results,
// provider, engine }`; `GET {base}/search/engines` lists them.
//
// The gateway already runs engine selection and failover, so a search without
// an `engine` is exactly one request. Pinning an engine sends that id and never
// falls back to a different engine behind the caller's back.
//
// The gateway is the operator's own service (a local or self-hosted instance),
// so the base URL may be an HTTP loopback address.

export const DEFAULT_FREELLMAPI_BASE_URL = "http://localhost:3001/v1";
/** Ask the gateway for its engine catalog instead of searching. */
export const FREELLMAPI_LIST_ENGINES = "list";

const CONFIG_PATH = getWebSearchConfigPath();
const SEARCH_TIMEOUT_MS = 45_000;
const ENGINES_TIMEOUT_MS = 15_000;
// Short enough that a dashboard change reaches the next search, long enough that
// a burst of searches lists the catalog once.
const ENGINES_CACHE_TTL_MS = 60_000;
const MAX_REQUEST_RESULTS = 20;
// The gateway caps page text near 1,500 characters; keep a little headroom.
const MAX_SNIPPET_CHARS = 2_000;
const MAX_ERROR_BODY_CHARS = 300;
const LIST_ENGINES_QUERY = "FreeLLMAPI search engines";

export interface FreeLLMAPIQueryOptions extends SearchOptions {
	/** `news` restricts the gateway's engine selection to news search. */
	topic?: "general" | "news";
	/** Engine id from the gateway's catalog, or FREELLMAPI_LIST_ENGINES. Omit for automatic gateway routing. */
	engine?: string;
	/** Ask engines that support it for a short generated answer. */
	includeAnswer?: boolean;
}

export interface FreeLLMAPIEngine {
	id: string;
	provider: string;
	name: string;
	available: boolean;
}

interface FreeLLMAPIConfig {
	freellmapiBaseUrl?: unknown;
	freellmapiApiKey?: unknown;
	freellmapiEngine?: unknown;
	freellmapiTopic?: unknown;
	freellmapiIncludeAnswer?: unknown;
}

let cachedConfig: FreeLLMAPIConfig | null = null;
let cachedEngines: { baseUrl: string; fetchedAt: number; engines: FreeLLMAPIEngine[] } | null = null;

function loadConfig(): FreeLLMAPIConfig {
	if (cachedConfig) return cachedConfig;
	if (!existsSync(CONFIG_PATH)) {
		cachedConfig = {};
		return cachedConfig;
	}
	const raw = readFileSync(CONFIG_PATH, "utf-8");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to parse ${CONFIG_PATH}: ${message}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid config in ${CONFIG_PATH}: expected a JSON object`);
	}
	cachedConfig = parsed as FreeLLMAPIConfig;
	return cachedConfig;
}

export function getFreeLLMAPIBaseUrl(): string {
	return resolveApiBaseUrl({
		configKey: "freellmapiBaseUrl",
		configuredValue: loadConfig().freellmapiBaseUrl,
		defaultValue: DEFAULT_FREELLMAPI_BASE_URL,
		environmentKey: "FREELLMAPI_BASE_URL",
		environmentValue: process.env.FREELLMAPI_BASE_URL,
	});
}

async function requireApiKey(signal?: AbortSignal): Promise<string> {
	const apiKey = await resolveCredential({
		provider: "FreeLLMAPI",
		configuredValue: loadConfig().freellmapiApiKey,
		environmentValue: process.env.FREELLMAPI_API_KEY,
		signal,
	});
	if (!apiKey) {
		throw new Error(
			"FreeLLMAPI API key not found. Either:\n" +
			`  1. Create ${CONFIG_PATH} with { "freellmapiApiKey": "your-unified-key" }\n` +
			"  2. Set FREELLMAPI_API_KEY environment variable\n" +
			"Use the gateway's unified key from its dashboard (Keys page)",
		);
	}
	return apiKey;
}

function configuredEngine(): string | undefined {
	const value = loadConfig().freellmapiEngine;
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim()) throw new Error(`freellmapiEngine in ${CONFIG_PATH} must be a non-empty engine id`);
	return value.trim();
}

function configuredTopic(): "general" | "news" | undefined {
	const value = loadConfig().freellmapiTopic;
	if (value === undefined) return undefined;
	if (value !== "general" && value !== "news") throw new Error(`freellmapiTopic in ${CONFIG_PATH} must be "general" or "news"`);
	return value;
}

function configuredIncludeAnswer(): boolean {
	const value = loadConfig().freellmapiIncludeAnswer;
	if (value === undefined) return false;
	if (typeof value !== "boolean") throw new Error(`freellmapiIncludeAnswer in ${CONFIG_PATH} must be a boolean`);
	return value;
}

export function isFreeLLMAPIAvailable(): boolean {
	try {
		getFreeLLMAPIBaseUrl();
	} catch {
		return false;
	}
	return hasCredentialSource({
		provider: "FreeLLMAPI",
		configuredValue: loadConfig().freellmapiApiKey,
		environmentValue: process.env.FREELLMAPI_API_KEY,
	});
}

function text(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isAbortSignal(err: unknown, signal: AbortSignal | undefined): boolean {
	if (signal?.aborted) return true;
	const message = errorMessage(err).toLowerCase();
	return message.includes("abort") && !message.includes("aborted due to timeout");
}

function invalidResponse(message: string): Error {
	return new Error(`FreeLLMAPI returned invalid response: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function apiHeaders(apiKey: string): Record<string, string> {
	return {
		Accept: "application/json",
		"Content-Type": "application/json",
		// Bearer only: the gateway also accepts credentials in a query parameter below /v1beta, which leaks them.
		Authorization: `Bearer ${apiKey}`,
	};
}

/** Errors are `{ error: { message, type, code? } }`; show the readable part. */
function describeErrorBody(body: string): string {
	try {
		const parsed: unknown = JSON.parse(body);
		if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") return text(parsed.error.message);
	} catch {
	}
	return text(body);
}

function engineListError(status: number, detail: string, apiKey: string): Error {
	const hint = status === 401 || status === 403
		? " (check the FreeLLMAPI API key and the gateway's search keys)"
		: "";
	return new Error(`FreeLLMAPI error ${status}: ${redactCredential(detail, apiKey).slice(0, MAX_ERROR_BODY_CHARS)}${hint}`);
}

function parseEngines(value: unknown): FreeLLMAPIEngine[] {
	if (!isRecord(value)) throw invalidResponse("expected an object envelope");
	if (!Array.isArray(value.data)) throw invalidResponse("expected a data array");
	const engines: FreeLLMAPIEngine[] = [];
	for (const entry of value.data) {
		if (!isRecord(entry)) continue;
		const id = text(entry.id);
		if (!id) continue;
		engines.push({
			id,
			provider: text(entry.provider),
			name: text(entry.name),
			// Only an explicit `true` counts: a missing or non-boolean flag must not present an unusable engine.
			available: entry.available === true,
		});
	}
	return engines;
}

async function fetchEngines(baseUrl: string, signal?: AbortSignal): Promise<FreeLLMAPIEngine[]> {
	const apiKey = await requireApiKey(signal);
	const activityId = activityMonitor.logStart({ type: "api", query: LIST_ENGINES_QUERY });
	const timeoutSignal = AbortSignal.timeout(ENGINES_TIMEOUT_MS);
	try {
		const response = await fetchWithCredentialRedirects(`${baseUrl}/search/engines`, {
			method: "GET",
			headers: apiHeaders(apiKey),
			signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
		}, ["Authorization"]);
		if (!response.ok) {
			const detail = describeErrorBody(await response.text());
			activityMonitor.logError(activityId, `HTTP ${response.status}`);
			throw engineListError(response.status, detail, apiKey);
		}
		let raw: unknown;
		try {
			raw = await response.json();
		} catch (err) {
			if (isAbortSignal(err, signal) || timeoutSignal.aborted) throw err;
			throw invalidResponse(`invalid JSON: ${errorMessage(err)}`);
		}
		const engines = parseEngines(raw);
		activityMonitor.logComplete(activityId, response.status);
		return engines;
	} catch (err) {
		if (signal?.aborted) activityMonitor.logComplete(activityId, 0);
		else activityMonitor.logError(activityId, redactCredential(errorMessage(err), apiKey));
		throw err;
	}
}

/**
 * The gateway's enabled search engines, in failover order. Cached for a minute
 * per base URL; `refresh` re-reads the gateway so a dashboard change lands
 * without restarting Pi.
 */
export async function listFreeLLMAPIEngines(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<FreeLLMAPIEngine[]> {
	const baseUrl = getFreeLLMAPIBaseUrl();
	const cached = cachedEngines;
	if (!options.refresh && cached && cached.baseUrl === baseUrl && Date.now() - cached.fetchedAt < ENGINES_CACHE_TTL_MS) {
		return cached.engines;
	}
	const engines = await fetchEngines(baseUrl, options.signal);
	cachedEngines = { baseUrl, fetchedAt: Date.now(), engines };
	return engines;
}

/** Clears the discovery cache; tests and a base-URL change use it. */
export function resetFreeLLMAPIEngineCache(): void {
	cachedEngines = null;
}

function availableEngineIds(engines: readonly FreeLLMAPIEngine[]): string {
	const ids = engines.filter((engine) => engine.available).map((engine) => engine.id);
	return ids.length > 0 ? ids.join(", ") : "(none enabled)";
}

/**
 * Validates a pinned engine against the catalog. Discovery is advisory: a
 * gateway that cannot list engines still receives the request, so only an
 * engine the catalog actually reports as unknown or unusable stops the search.
 */
async function assertEngineUsable(engine: string, signal?: AbortSignal): Promise<void> {
	let engines: FreeLLMAPIEngine[];
	try {
		engines = await listFreeLLMAPIEngines({ signal });
	} catch (err) {
		if (isAbortSignal(err, signal)) throw err;
		return;
	}
	let match = engines.find((entry) => entry.id === engine);
	if (!match) {
		try {
			engines = await listFreeLLMAPIEngines({ refresh: true, signal });
		} catch (err) {
			if (isAbortSignal(err, signal)) throw err;
			return;
		}
		match = engines.find((entry) => entry.id === engine);
	}
	if (!match) {
		throw new Error(`Unknown FreeLLMAPI engine ${JSON.stringify(engine)}. Available engines: ${availableEngineIds(engines)}`);
	}
	if (!match.available) {
		throw new Error(`FreeLLMAPI engine ${JSON.stringify(engine)} is currently unavailable. Available engines: ${availableEngineIds(engines)}`);
	}
}

function parseSearchPayload(value: unknown): { results: unknown[]; answer: string; provider: string; engine: string } {
	if (!isRecord(value)) throw invalidResponse("expected an object envelope");
	if (!Array.isArray(value.results)) throw invalidResponse("expected a results array");
	return {
		results: value.results,
		answer: text(value.answer),
		provider: text(value.provider),
		engine: text(value.engine),
	};
}

function normalizeResult(entry: unknown, index: number): SearchResult | null {
	if (!isRecord(entry)) return null;
	const rawUrl = text(entry.url);
	if (!rawUrl) return null;
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	const score = typeof entry.score === "number" && Number.isFinite(entry.score) ? entry.score : undefined;
	return {
		title: text(entry.title) || `Source ${index + 1}`,
		url: url.href,
		snippet: text(entry.content).slice(0, MAX_SNIPPET_CHARS),
		...(score !== undefined ? { score } : {}),
	};
}

function listEnginesAnswer(engines: readonly FreeLLMAPIEngine[]): string {
	if (engines.length === 0) return "FreeLLMAPI reports no search engines. Enable one in the gateway's Models → Search page.";
	const lines = engines.map((engine) => {
		const details = [engine.provider, engine.name].filter((part) => part.length > 0).join(" · ");
		return `- ${engine.id}${details ? ` (${details})` : ""}: ${engine.available ? "available" : "unavailable"}`;
	});
	return [
		`FreeLLMAPI search engines (${engines.length}):`,
		...lines,
		"",
		"Pass an available id as the `engine` search argument, or omit it to let the gateway route the search itself.",
	].join("\n");
}

async function listEnginesResponse(options: FreeLLMAPIQueryOptions): Promise<SearchResponse> {
	const engines = await listFreeLLMAPIEngines({ refresh: true, signal: options.signal });
	return { answer: listEnginesAnswer(engines), results: [] };
}

// FreeLLMAPI exposes no recency or domain parameter, so `recencyFilter` is
// ignored and `domainFilter` is applied to the returned results locally.
export async function searchWithFreeLLMAPI(query: string, options: FreeLLMAPIQueryOptions = {}): Promise<SearchResponse> {
	const requestedEngine = typeof options.engine === "string" && options.engine.trim() ? options.engine.trim() : undefined;
	const engine = requestedEngine ?? configuredEngine();
	if (engine === FREELLMAPI_LIST_ENGINES) return listEnginesResponse(options);

	const apiKey = await requireApiKey(options.signal);
	const baseUrl = getFreeLLMAPIBaseUrl();
	if (engine !== undefined && engine !== "auto") await assertEngineUsable(engine, options.signal);

	const numResults = normalizeSearchResultCount(options.numResults);
	// The gateway has no domain parameter, so filters are applied locally; ask for headroom when they can drop results.
	const hasDomainFilter = (options.domainFilter ?? []).some((domain) => domain.trim().length > 0);
	const topic = options.topic ?? configuredTopic();
	const includeAnswer = options.includeAnswer ?? configuredIncludeAnswer();

	const body: Record<string, unknown> = {
		query,
		max_results: hasDomainFilter ? Math.min(MAX_REQUEST_RESULTS, numResults + 5) : numResults,
	};
	if (topic !== undefined) body.topic = topic;
	if (includeAnswer) body.include_answer = true;
	// Omitting `engine` (and "auto") lets the gateway choose and fail over itself.
	if (engine !== undefined && engine !== "auto") body.engine = engine;

	const activityId = activityMonitor.logStart({ type: "api", query });
	const timeoutSignal = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	let response: Response;
	let payload: ReturnType<typeof parseSearchPayload>;
	try {
		response = await fetchWithCredentialRedirects(`${baseUrl}/search`, {
			method: "POST",
			headers: apiHeaders(apiKey),
			body: JSON.stringify(body),
			signal: options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal,
		}, ["Authorization"]);
		if (!response.ok) {
			const detail = describeErrorBody(await response.text());
			const hint = response.status === 429 ? " (gateway rate limit or exhausted engine quota)" : "";
			throw new Error(`FreeLLMAPI error ${response.status}: ${redactCredential(detail, apiKey).slice(0, MAX_ERROR_BODY_CHARS)}${hint}`);
		}
		let raw: unknown;
		try {
			raw = await response.json();
		} catch (err) {
			if (isAbortSignal(err, options.signal) || timeoutSignal.aborted) throw err;
			throw invalidResponse(`invalid JSON: ${errorMessage(err)}`);
		}
		payload = parseSearchPayload(raw);
	} catch (err) {
		if (options.signal?.aborted) {
			activityMonitor.logComplete(activityId, 0);
			throw new Error("Aborted");
		}
		const message = redactCredential(errorMessage(err), apiKey);
		const providerTimeout = timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError");
		const outgoing = providerTimeout
			? new Error(`FreeLLMAPI request timed out after ${Math.round(SEARCH_TIMEOUT_MS / 1000)}s`)
			: (() => {
				if (message === errorMessage(err) && err instanceof Error) return err;
				const redactedError = new Error(message);
				if (err instanceof Error) redactedError.name = err.name;
				return redactedError;
			})();
		activityMonitor.logError(activityId, errorMessage(outgoing));
		throw outgoing;
	}
	activityMonitor.logComplete(activityId, response.status);

	const seen = new Set<string>();
	const results: SearchResult[] = [];
	for (const entry of payload.results) {
		const result = normalizeResult(entry, results.length);
		if (!result) continue;
		if (seen.has(result.url)) continue;
		seen.add(result.url);
		results.push(result);
	}
	const filtered = applyDomainFilter(results, options.domainFilter).slice(0, numResults);

	const answerParts: string[] = [];
	if (payload.answer) answerParts.push(payload.answer);
	if (filtered.length > 0) answerParts.push(formatSearchResultsAsAnswer(filtered));
	// Keep attribution: the gateway chose or was given an engine, and provider names the platform.
	const servedBy = [payload.provider, payload.engine].filter((part) => part.length > 0);
	if (servedBy.length > 0 && (filtered.length > 0 || payload.answer)) answerParts.push(`Engine: ${servedBy.join(" / ")}`);

	return { answer: answerParts.join("\n\n"), results: filtered };
}
