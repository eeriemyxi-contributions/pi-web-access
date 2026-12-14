import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { activityMonitor } from "./activity.ts";
import { normalizeDomain } from "./domain-filter-normalization.ts";
import { fetchRemoteUrl, loadSsrfConfig } from "./ssrf-protection.ts";
import type { SearchOptions, SearchResult, SearchResponse } from "./perplexity.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";
import { getWebSearchConfigPath, isLoopbackHostname } from "./utils.ts";

const CONFIG_PATH = getWebSearchConfigPath();
const STATE_FILE = "searxng-instances.json";
const SEARCH_TIMEOUT_MS = 30_000;
/** Time one instance gets per request before the pool moves on. */
const PER_ATTEMPT_TIMEOUT_MS = 10_000;
/** Below this much remaining budget no further instance is tried. */
const MIN_ATTEMPT_MS = 2_500;
/** How long "this instance does not serve JSON" is remembered. */
const HTML_ONLY_TTL_MS = 30 * 60_000;
const BASE_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 30 * 60_000;
const DEFAULT_LATENCY_MS = 1_500;

interface WebSearchConfig {
	searxngBaseUrl?: unknown;
	searxngBaseUrls?: unknown;
	searxngHeaders?: unknown;
	searxngEngines?: unknown;
	searxngExcludeEngines?: unknown;
}

interface NormalizedDomainFilters {
	allowed: string[];
	blocked: string[];
}

interface SearXNGResult {
	title?: string;
	url?: string;
	content?: string;
	engine?: string;
	engines?: string[];
}

interface SearXNGResponse {
	results?: SearXNGResult[];
	answers?: string[];
}

interface InstanceState {
	jsonDisabledUntil?: number;
	cooldownUntil?: number;
	failures: number;
	successes: number;
	latencyMs?: number;
	lastError?: string;
}

type InstanceStateMap = Record<string, InstanceState>;

let cachedConfig: WebSearchConfig | null = null;

function loadConfig(): WebSearchConfig {
	if (cachedConfig) return cachedConfig;
	if (!existsSync(CONFIG_PATH)) {
		cachedConfig = {};
		return cachedConfig;
	}

	const raw = readFileSync(CONFIG_PATH, "utf-8");
	try {
		cachedConfig = JSON.parse(raw) as WebSearchConfig;
		return cachedConfig;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to parse ${CONFIG_PATH}: ${message}`);
	}
}

function normalizeBaseUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		if (url.username || url.password) return null;
		url.pathname = url.pathname.replace(/\/+$/, "");
		url.search = "";
		url.hash = "";
		return url.toString().replace(/\/+$/, "");
	} catch {
		return null;
	}
}

function parseBaseUrlList(value: unknown): string[] {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : [];
	const urls: string[] = [];
	for (const entry of raw) {
		const normalized = normalizeBaseUrl(entry);
		if (normalized && !urls.includes(normalized)) urls.push(normalized);
	}
	return urls;
}

/**
 * Configured instances in priority order. `SEARXNG_BASE_URLS` (comma/space separated)
 * and then `SEARXNG_BASE_URL` replace the config file, matching how the single base URL
 * already worked. `searxngBaseUrls` and `searxngBaseUrl` are combined so a pool can be
 * extended without dropping the first instance.
 */
function getBaseUrls(): string[] {
	const envList = process.env.SEARXNG_BASE_URLS;
	if (envList !== undefined) return parseBaseUrlList(envList);
	const envSingle = process.env.SEARXNG_BASE_URL;
	if (envSingle !== undefined) return parseBaseUrlList([envSingle]);

	const config = loadConfig();
	const configured = parseBaseUrlList(config.searxngBaseUrls);
	for (const url of parseBaseUrlList([config.searxngBaseUrl])) {
		if (!configured.includes(url)) configured.push(url);
	}
	return configured;
}

function isValidHeaderValue(value: string): boolean {
	try {
		new Headers({ "x-pi-web-access-validation": value });
		return true;
	} catch {
		return false;
	}
}

function normalizeHeaders(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const headers: Record<string, string> = {};
	for (const [key, headerValue] of Object.entries(value as Record<string, unknown>)) {
		if (typeof headerValue !== "string") continue;
		const name = key.trim();
		// RFC 7230 token chars only — reject empty or malformed header names.
		if (!name || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
		if (!isValidHeaderValue(headerValue)) continue;
		headers[name] = headerValue;
	}
	return headers;
}

function getConfiguredHeaders(): Record<string, string> {
	return normalizeHeaders(loadConfig().searxngHeaders);
}

function parseEngineList(value: unknown): string[] {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	return raw
		.filter((entry): entry is string => typeof entry === "string")
		.map(entry => entry.trim())
		.filter(entry => entry.length > 0);
}

/** Optional per-request engine allowlist, sent as `engines=`: instances without the
 * engine simply return fewer hits. */
function getIncludedEngines(): string[] {
	return parseEngineList(loadConfig().searxngEngines);
}

/** Optional engine denylist applied to JSON results by name. Some instances enable
 * engines that emit click-tracker URLs (Brave's `/go/v1/...`), which are useless as
 * citations; filtering locally keeps every instance in the pool usable. */
function getExcludedEngines(): Set<string> {
	return new Set(parseEngineList(loadConfig().searxngExcludeEngines).map(name => name.toLowerCase()));
}

function mergeDefaultHeaders(configured: Record<string, string>, accept = "application/json"): Record<string, string> {
	const headers: Record<string, string> = { Accept: accept };
	for (const [name, value] of Object.entries(configured)) {
		for (const existing of Object.keys(headers)) {
			if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
		}
		headers[name] = value;
	}
	return headers;
}

function requireBaseUrls(): string[] {
	const baseUrls = getBaseUrls();
	if (baseUrls.length > 0) return baseUrls;
	throw new Error(
		"SearXNG base URL is invalid or missing. Either:\n" +
		`  1. Create ${CONFIG_PATH} with { "searxngBaseUrls": ["https://search.example.com"] }\n` +
		"  2. Set SEARXNG_BASE_URLS (or SEARXNG_BASE_URL) to one or more HTTP(S) URLs",
	);
}

function normalizeDomainFilters(domainFilter: string[] | undefined): NormalizedDomainFilters {
	const filters: NormalizedDomainFilters = { allowed: [], blocked: [] };
	for (const raw of domainFilter ?? []) {
		const domain = normalizeDomain(raw);
		if (!domain) continue;
		const target = raw.trim().startsWith("-") ? filters.blocked : filters.allowed;
		if (!target.includes(domain)) target.push(domain);
	}
	return filters;
}

function buildSearXNGQuery(query: string, filters: NormalizedDomainFilters): string {
	const parts = [query];
	if (filters.allowed.length === 1) {
		parts.push(`site:${filters.allowed[0]}`);
	} else if (filters.allowed.length > 1) {
		parts.push(filters.allowed.map(domain => `site:${domain}`).join(" OR "));
	}
	for (const domain of filters.blocked) parts.push(`-site:${domain}`);
	return parts.join(" ");
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
	return hostname === domain || hostname.endsWith(`.${domain}`);
}

function matchesDomainFilters(url: string, filters: NormalizedDomainFilters): boolean {
	if (filters.allowed.length === 0 && filters.blocked.length === 0) return true;
	let hostname: string;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	if (filters.allowed.length > 0 && !filters.allowed.some(domain => hostMatchesDomain(hostname, domain))) return false;
	return !filters.blocked.some(domain => hostMatchesDomain(hostname, domain));
}

function mapTimeRange(recencyFilter: SearchOptions["recencyFilter"]): string | null {
	return recencyFilter === "day" || recencyFilter === "week" || recencyFilter === "month" || recencyFilter === "year"
		? recencyFilter
		: null;
}

// ---------------------------------------------------------------------------
// Per-instance state, persisted beside the config so several Pi processes share
// what they learned about each instance (JSON availability, rate limits, speed).

function getStatePath(): string {
	const override = process.env.SEARXNG_STATE_PATH;
	if (override) return override;
	return join(dirname(CONFIG_PATH), STATE_FILE);
}

function freshState(): InstanceState {
	return { failures: 0, successes: 0 };
}

function sanitizeState(value: unknown): InstanceState {
	const state = freshState();
	if (!value || typeof value !== "object" || Array.isArray(value)) return state;
	const record = value as Record<string, unknown>;
	if (typeof record.jsonDisabledUntil === "number" && Number.isFinite(record.jsonDisabledUntil)) state.jsonDisabledUntil = record.jsonDisabledUntil;
	if (typeof record.cooldownUntil === "number" && Number.isFinite(record.cooldownUntil)) state.cooldownUntil = record.cooldownUntil;
	if (typeof record.failures === "number" && Number.isFinite(record.failures)) state.failures = Math.max(0, Math.min(8, Math.floor(record.failures)));
	if (typeof record.successes === "number" && Number.isFinite(record.successes)) state.successes = Math.max(0, Math.floor(record.successes));
	if (typeof record.latencyMs === "number" && Number.isFinite(record.latencyMs)) state.latencyMs = Math.max(0, record.latencyMs);
	if (typeof record.lastError === "string") state.lastError = record.lastError;
	return state;
}

let cachedStates: InstanceStateMap | null = null;

function loadStates(): InstanceStateMap {
	if (cachedStates) return cachedStates;
	const states: InstanceStateMap = {};
	const path = getStatePath();
	if (existsSync(path)) {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
			const instances = parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as { instances?: unknown }).instances
				: undefined;
			if (instances && typeof instances === "object" && !Array.isArray(instances)) {
				for (const [baseUrl, value] of Object.entries(instances as Record<string, unknown>)) {
					const normalized = normalizeBaseUrl(baseUrl);
					if (normalized) states[normalized] = sanitizeState(value);
				}
			}
		} catch {
			// A corrupt cache must not break searching; start fresh.
		}
	}
	cachedStates = states;
	return states;
}

function saveStates(): void {
	if (!cachedStates) return;
	const path = getStatePath();
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ version: 1, instances: cachedStates }), "utf-8");
	} catch {
		// Losing the cache only costs an extra probe later.
	}
}

function getInstanceState(baseUrl: string): InstanceState {
	const states = loadStates();
	const state = states[baseUrl] ?? freshState();
	states[baseUrl] = state;
	return state;
}

function isJSONDisabled(baseUrl: string, now = Date.now()): boolean {
	return (getInstanceState(baseUrl).jsonDisabledUntil ?? 0) > now;
}

function rememberJSONDisabled(baseUrl: string, now = Date.now()): void {
	const state = getInstanceState(baseUrl);
	state.jsonDisabledUntil = now + HTML_ONLY_TTL_MS;
	saveStates();
}

function isCoolingDown(baseUrl: string, now = Date.now()): boolean {
	return (getInstanceState(baseUrl).cooldownUntil ?? 0) > now;
}

function recordSuccess(baseUrl: string, latencyMs: number, now = Date.now()): void {
	const state = getInstanceState(baseUrl);
	state.failures = 0;
	state.successes += 1;
	state.cooldownUntil = 0;
	delete state.lastError;
	state.latencyMs = state.latencyMs === undefined
		? latencyMs
		: Math.round(state.latencyMs * 0.7 + latencyMs * 0.3);
	void now;
	saveStates();
}

function cooldownFor(status: number | undefined, failures: number): number {
	// 429/403/418 are rate limits or bot walls: back off harder than a timeout.
	const base = status === 429 || status === 403 || status === 418 ? BASE_COOLDOWN_MS * 2 : BASE_COOLDOWN_MS;
	return Math.min(MAX_COOLDOWN_MS, base * 2 ** Math.min(Math.max(failures - 1, 0), 4));
}

function recordFailure(baseUrl: string, error: InstanceFailure, now = Date.now()): void {
	const state = getInstanceState(baseUrl);
	state.failures = Math.min(8, state.failures + 1);
	state.successes = 0;
	state.cooldownUntil = now + cooldownFor(error.status, state.failures);
	state.lastError = error.message.slice(0, 200);
	saveStates();
}

/** Clears the in-process format/health cache (tests); the file cache is kept. */
export function resetSearXNGFormatCache(): void {
	cachedStates = null;
}

/** Clears both the in-process and the persisted per-instance state (tests). */
export function resetSearXNGInstanceState(): void {
	cachedStates = null;
	try {
		const path = getStatePath();
		if (existsSync(path)) writeFileSync(path, JSON.stringify({ version: 1, instances: {} }), "utf-8");
	} catch {
		// Nothing to clear.
	}
}

type SortableInstance = {
	baseUrl: string;
	cooling: boolean;
	jsonDisabled: boolean;
	cost: number;
};

function rankInstances(baseUrls: readonly string[], now = Date.now()): string[] {
	const ranked: SortableInstance[] = baseUrls.map(baseUrl => {
		const state = getInstanceState(baseUrl);
		const cooling = (state.cooldownUntil ?? 0) > now;
		const jsonDisabled = (state.jsonDisabledUntil ?? 0) > now;
		const latency = state.latencyMs ?? DEFAULT_LATENCY_MS;
		const cost = (cooling ? 60_000 : 0) + latency + (jsonDisabled ? 300 : 0) + state.failures * 500;
		return { baseUrl, cooling, jsonDisabled, cost };
	});
	ranked.sort((a, b) => a.cost - b.cost || a.baseUrl.localeCompare(b.baseUrl));
	// Instances in cooldown are still kept at the end as a last resort: a single
	// instance that got rate-limited once must not make searches fail forever.
	return ranked.map(entry => entry.baseUrl);
}

export function isSearXNGAvailable(): boolean {
	const baseUrls = getBaseUrls();
	if (baseUrls.length === 0) return false;
	loadSsrfConfig();
	return true;
}

function collapse(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function answerText(results: readonly SearchResult[], answers: readonly string[] = []): string {
	return [...answers, ...results.map(result => result.snippet
		? `${result.snippet}\nSource: ${result.title} (${result.url})`
		: `Source: ${result.title} (${result.url})`)].join("\n\n");
}

class JSONDisabledError extends Error {}

class InstanceFailure extends Error {
	status: number | undefined;
	constructor(message: string, status?: number) {
		super(message);
		this.name = "InstanceFailure";
		this.status = status;
	}
}

async function requestSearXNG(url: URL, accept: string, signal: AbortSignal): Promise<Response> {
	return fetchRemoteUrl(url, {
		method: "GET",
		headers: mergeDefaultHeaders(getConfiguredHeaders(), accept),
		signal,
	}, {
		...loadSsrfConfig(),
		allowLoopback: isLoopbackHostname(url.hostname),
		onRedirect: ({ from, to, init }) => from.origin === to.origin ? init : { ...init, headers: { Accept: accept } },
	});
}

interface SearXNGPage {
	status: number;
	results: SearchResult[];
	answers: string[];
}

function buildSearchUrl(baseUrl: string, searchQuery: string, timeRange: string | null, format?: string): URL {
	const url = new URL(`${baseUrl}/search`);
	url.searchParams.set("q", searchQuery);
	if (format) url.searchParams.set("format", format);
	if (timeRange) url.searchParams.set("time_range", timeRange);
	const engines = getIncludedEngines();
	if (engines.length > 0) url.searchParams.set("engines", engines.join(","));
	return url;
}

/** A result must resolve to a real page; engines that emit relative redirect stubs
 * (`http:///go/v1/...`) produce unusable citations. */
function isUsableResultUrl(value: unknown): boolean {
	if (typeof value !== "string" || !value) return false;
	try {
		const url = new URL(value);
		return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
	} catch {
		return false;
	}
}

function isExcludedEngine(item: SearXNGResult, excluded: ReadonlySet<string>): boolean {
	if (excluded.size === 0) return false;
	const names = [item.engine, ...(item.engines ?? [])]
		.filter((name): name is string => typeof name === "string")
		.map(name => name.toLowerCase());
	return names.some(name => excluded.has(name));
}

function mapResults(items: SearXNGResult[] | undefined, filters: NormalizedDomainFilters, numResults: number): SearchResult[] {
	const excluded = getExcludedEngines();
	const results: SearchResult[] = [];
	for (const item of items ?? []) {
		if (!isUsableResultUrl(item.url) || !matchesDomainFilters(item.url as string, filters)) continue;
		if (isExcludedEngine(item, excluded)) continue;
		results.push({ title: item.title || (item.url as string), url: item.url as string, snippet: item.content || "" });
		if (results.length >= numResults) break;
	}
	return results;
}

function httpFailureMessage(kind: string, status: number, body: string): string {
	// 403/418 from a SearXNG instance is a bot wall or rate limit, not a credential
	// problem. Routing reads statuses from `error 403`/`HTTP 403` style messages and
	// would classify those as auth and stop the fallback chain, so the blocked case
	// is phrased with "rate limited" instead.
	if (status === 403 || status === 418) return `SearXNG ${kind} refused the request (${status}; rate limited)`;
	return `SearXNG ${kind} error ${status}: ${body.slice(0, 300)}`;
}

async function searchSearXNGJSON(baseUrl: string, searchQuery: string, timeRange: string | null, filters: NormalizedDomainFilters, numResults: number, signal: AbortSignal): Promise<SearXNGPage> {
	const response = await requestSearXNG(buildSearchUrl(baseUrl, searchQuery, timeRange, "json"), "application/json", signal);
	if (!response.ok) {
		const errorText = await response.text();
		// Instances with JSON left out of `search.formats` answer 403 (or another 4xx with an HTML body).
		if (response.status === 403 || response.status === 404 || (response.status === 400 && /format|json/i.test(errorText))) {
			throw new JSONDisabledError(`SearXNG does not serve JSON (HTTP ${response.status})`);
		}
		throw new InstanceFailure(httpFailureMessage("search", response.status, errorText), response.status);
	}

	let body: string;
	try {
		body = await response.text();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new InstanceFailure(`SearXNG returned invalid JSON: ${message}`);
	}
	const contentType = response.headers.get("content-type");
	if (contentType?.toLowerCase().includes("html") || body.trimStart().startsWith("<")) {
		throw new JSONDisabledError("SearXNG answered the JSON request with an HTML page");
	}

	let data: SearXNGResponse;
	try {
		data = JSON.parse(body) as SearXNGResponse;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new InstanceFailure(`SearXNG returned invalid JSON: ${message}`);
	}

	const answers = (data.answers ?? [])
		.filter((answer): answer is string => typeof answer === "string" && answer.trim().length > 0)
		.map(answer => answer.trim());
	return { status: response.status, results: mapResults(data.results, filters, numResults), answers };
}

/** `http:///go/v1/...` is a click stub, not a page. Relative hrefs are fine. */
function isUsableHref(href: string): boolean {
	return /^https?:/i.test(href) ? /^https?:\/\/[^/\s]/i.test(href) : true;
}

// The HTML results page carries the same hits as the JSON API: one `article.result` per
// hit with a link, an `h3` title and `p.content` snippet. Themes vary, so the first
// result-ish link in each container is used when the preferred selectors miss.
async function searchSearXNGHTML(baseUrl: string, searchQuery: string, timeRange: string | null, filters: NormalizedDomainFilters, numResults: number, signal: AbortSignal): Promise<SearXNGPage> {
	const response = await requestSearXNG(buildSearchUrl(baseUrl, searchQuery, timeRange), "text/html", signal);
	if (!response.ok) {
		const errorText = await response.text();
		throw new InstanceFailure(httpFailureMessage("HTML search", response.status, errorText), response.status);
	}

	const body = await response.text();
	const { parseHTML } = await import("linkedom");
	const { document } = parseHTML(body);
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	const containers = document.querySelectorAll("article.result, .result");
	for (const container of containers) {
		const classes = container.classList;
		if (classes?.contains("result--ad") || classes?.contains("result-no-result") || classes?.contains("no-results")) continue;
		const anchor = container.querySelector("a.url_header") ?? container.querySelector("h3 a") ?? container.querySelector("a[href]");
		const href = anchor?.getAttribute("href")?.trim() ?? "";
		if (!href || !isUsableHref(href)) continue;
		let resultUrl: URL;
		try {
			resultUrl = new URL(href, baseUrl);
		} catch {
			continue;
		}
		if (resultUrl.protocol !== "http:" && resultUrl.protocol !== "https:") continue;
		if (seen.has(resultUrl.href)) continue;
		seen.add(resultUrl.href);
		if (!matchesDomainFilters(resultUrl.href, filters)) continue;
		results.push({
			title: collapse(container.querySelector("h3")?.textContent) || collapse(anchor?.textContent) || resultUrl.href,
			url: resultUrl.href,
			snippet: collapse(container.querySelector("p.content, .result-content")?.textContent),
		});
		if (results.length >= numResults) break;
	}

	// A 200 with neither results nor a result list is a bot wall or an error page,
	// not "0 hits". Treating it as a failure moves the pool to the next instance.
	if (results.length === 0 && containers.length === 0 && BOT_WALL_PATTERN.test(body.slice(0, 8000))) {
		throw new InstanceFailure("SearXNG instance showed a bot check instead of results (rate limited)");
	}
	return { status: response.status, results, answers: [] };
}

// Pages served by anti-bot gateways (Anubis, Substation, Cloudflare, JS walls) carry
// no result containers, so they would otherwise look like an empty search.
const BOT_WALL_PATTERN = /anubis|substation|checking your browser|just a moment|verifying your browser|javascript required|enable javascript|captcha/i;

async function searchInstance(baseUrl: string, searchQuery: string, timeRange: string | null, filters: NormalizedDomainFilters, numResults: number, signal: AbortSignal): Promise<SearXNGPage> {
	if (!isJSONDisabled(baseUrl)) {
		try {
			return await searchSearXNGJSON(baseUrl, searchQuery, timeRange, filters, numResults, signal);
		} catch (err) {
			if (!(err instanceof JSONDisabledError)) throw err;
			// Cache it so later searches skip the JSON request entirely.
			rememberJSONDisabled(baseUrl);
		}
	}
	return searchSearXNGHTML(baseUrl, searchQuery, timeRange, filters, numResults, signal);
}

function attemptSignal(overallSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return overallSignal ? AbortSignal.any([timeout, overallSignal]) : timeout;
}

export async function searchWithSearXNG(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
	const baseUrls = requireBaseUrls();
	const numResults = normalizeSearchResultCount(options.numResults);
	const filters = normalizeDomainFilters(options.domainFilter);
	const searchQuery = buildSearXNGQuery(query, filters);
	const timeRange = mapTimeRange(options.recencyFilter);
	const activityId = activityMonitor.logStart({ type: "api", query: searchQuery });
	const deadline = Date.now() + SEARCH_TIMEOUT_MS;
	const ordered = rankInstances(baseUrls);
	const failures: string[] = [];
	let lastError: InstanceFailure | undefined;
	let sawHealthyResponse = false;

	for (const baseUrl of ordered) {
		if (options.signal?.aborted) break;
		const remaining = deadline - Date.now();
		if (remaining < MIN_ATTEMPT_MS) {
			failures.push(`${baseUrl}: no time left`);
			break;
		}
		const timeoutMs = Math.min(PER_ATTEMPT_TIMEOUT_MS, remaining);
		const startedAt = Date.now();
		try {
			const page = await searchInstance(baseUrl, searchQuery, timeRange, filters, numResults, attemptSignal(options.signal, timeoutMs));
			recordSuccess(baseUrl, Date.now() - startedAt);
			if (page.results.length > 0 || ordered.length === 1) {
				activityMonitor.logComplete(activityId, page.status);
				return { answer: answerText(page.results, page.answers), results: page.results };
			}
			// Healthy instance without hits: remember that, but let the next one try.
			sawHealthyResponse = true;
			failures.push(`${baseUrl}: no results`);
		} catch (err) {
			if (options.signal?.aborted) {
				activityMonitor.logComplete(activityId, 0);
				throw err;
			}
			if (isAbortError(err)) {
				// A per-attempt timeout rather than the caller cancelling: the pool
				// moves to the next instance.
				const timeout = new InstanceFailure(`${baseUrl} timed out after ${timeoutMs}ms (timed out)`);
				recordFailure(baseUrl, timeout);
				lastError = timeout;
				failures.push(timeout.message);
				continue;
			}
			const failure = err instanceof InstanceFailure
				? err
				: new InstanceFailure(`${baseUrl} failed: ${err instanceof Error ? err.message : String(err)}`);
			recordFailure(baseUrl, failure);
			lastError = failure;
			failures.push(failure.message);
		}
	}

	if (options.signal?.aborted) {
		activityMonitor.logComplete(activityId, 0);
		throw options.signal.reason instanceof Error ? options.signal.reason : new Error("SearXNG search aborted");
	}

	if (sawHealthyResponse) {
		activityMonitor.logComplete(activityId, 200);
		return { answer: "", results: [] };
	}

	const message = lastError
		? `SearXNG search failed: ${lastError.message}${failures.length > 1 ? ` (${failures.length} instances tried)` : ""}`
		: `SearXNG search failed: no usable instance (${failures.join("; ") || "none configured"})`;
	const error = new InstanceFailure(message, lastError?.status);
	activityMonitor.logError(activityId, message);
	throw error;
}

function isAbortError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	if (err.name === "AbortError" || err.name === "TimeoutError") return true;
	if (err.message.toLowerCase().includes("abort")) return true;
	// Node fetch wraps a signal timer as `TypeError: fetch failed` with a TimeoutError cause.
	const cause = (err as { cause?: unknown }).cause;
	return cause instanceof Error && cause.name === "TimeoutError";
}
