import { existsSync, readFileSync } from "node:fs";
import { activityMonitor } from "./activity.ts";
import { normalizeDomain } from "./domain-filter-normalization.ts";
import { fetchRemoteUrl, loadSsrfConfig } from "./ssrf-protection.ts";
import type { SearchOptions, SearchResult, SearchResponse } from "./perplexity.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";
import { getWebSearchConfigPath, isLoopbackHostname } from "./utils.ts";

const CONFIG_PATH = getWebSearchConfigPath();
const SEARCH_TIMEOUT_MS = 30_000;

interface WebSearchConfig {
	searxngBaseUrl?: unknown;
	searxngHeaders?: unknown;
}

interface NormalizedDomainFilters {
	allowed: string[];
	blocked: string[];
}

interface SearXNGResult {
	title?: string;
	url?: string;
	content?: string;
}

interface SearXNGResponse {
	results?: SearXNGResult[];
	answers?: string[];
}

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

function getBaseUrl(): string | null {
	const configured = process.env.SEARXNG_BASE_URL;
	return configured !== undefined
		? normalizeBaseUrl(configured)
		: normalizeBaseUrl(loadConfig().searxngBaseUrl);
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

function requireBaseUrl(): string {
	const baseUrl = getBaseUrl();
	if (!baseUrl) {
		throw new Error(
			"SearXNG base URL is invalid or missing. Either:\n" +
			`  1. Create ${CONFIG_PATH} with { "searxngBaseUrl": "https://search.example.com" }\n` +
			"  2. Set SEARXNG_BASE_URL to an HTTP(S) URL",
		);
	}
	return baseUrl;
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

// SearXNG only serves JSON when `search.formats` lists it. Instances that leave it
// off answer the JSON request with 403 (or an HTML error page), so remember that per
// base URL and go straight to the HTML page on later searches instead of paying for
// the doomed JSON request every time. The entry expires so enabling JSON later is
// picked up without restarting Pi.
const HTML_ONLY_TTL_MS = 30 * 60_000;
const htmlOnlyUntil = new Map<string, number>();

function isHTMLOnly(baseUrl: string): boolean {
	const until = htmlOnlyUntil.get(baseUrl);
	if (until === undefined) return false;
	if (until <= Date.now()) {
		htmlOnlyUntil.delete(baseUrl);
		return false;
	}
	return true;
}

function rememberJSONDisabled(baseUrl: string): void {
	htmlOnlyUntil.set(baseUrl, Date.now() + HTML_ONLY_TTL_MS);
}

/** Clears the JSON-disabled cache (tests, and a base-URL change resets it naturally). */
export function resetSearXNGFormatCache(): void {
	htmlOnlyUntil.clear();
}

export function isSearXNGAvailable(): boolean {
	const baseUrl = getBaseUrl();
	if (baseUrl === null) return false;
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

async function requestSearXNG(url: URL, accept: string, options: SearchOptions): Promise<Response> {
	return fetchRemoteUrl(url, {
		method: "GET",
		headers: mergeDefaultHeaders(getConfiguredHeaders(), accept),
		signal: options.signal
			? AbortSignal.any([AbortSignal.timeout(SEARCH_TIMEOUT_MS), options.signal])
			: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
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
	return url;
}

function mapResults(items: SearXNGResult[] | undefined, filters: NormalizedDomainFilters, numResults: number): SearchResult[] {
	const results: SearchResult[] = [];
	for (const item of items ?? []) {
		if (!item.url || !matchesDomainFilters(item.url, filters)) continue;
		results.push({ title: item.title || item.url, url: item.url, snippet: item.content || "" });
		if (results.length >= numResults) break;
	}
	return results;
}

async function searchSearXNGJSON(baseUrl: string, searchQuery: string, timeRange: string | null, filters: NormalizedDomainFilters, numResults: number, options: SearchOptions): Promise<SearXNGPage> {
	const response = await requestSearXNG(buildSearchUrl(baseUrl, searchQuery, timeRange, "json"), "application/json", options);
	if (!response.ok) {
		const errorText = await response.text();
		// Instances with JSON left out of `search.formats` answer 403 (or another 4xx with an HTML body).
		if (response.status === 403 || response.status === 404 || (response.status === 400 && /format|json/i.test(errorText))) {
			throw new JSONDisabledError(`SearXNG does not serve JSON (HTTP ${response.status})`);
		}
		throw new Error(`SearXNG search error ${response.status}: ${errorText.slice(0, 300)}`);
	}

	let body: string;
	try {
		body = await response.text();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`SearXNG returned invalid JSON: ${message}`);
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
		throw new Error(`SearXNG returned invalid JSON: ${message}`);
	}

	const answers = (data.answers ?? [])
		.filter((answer): answer is string => typeof answer === "string" && answer.trim().length > 0)
		.map(answer => answer.trim());
	return { status: response.status, results: mapResults(data.results, filters, numResults), answers };
}

// The HTML results page carries the same hits as the JSON API: one `article.result` per
// hit with a link, an `h3` title and `p.content` snippet. Themes vary, so the first
// result-ish link in each container is used when the preferred selectors miss.
async function searchSearXNGHTML(baseUrl: string, searchQuery: string, timeRange: string | null, filters: NormalizedDomainFilters, numResults: number, options: SearchOptions): Promise<SearXNGPage> {
	const response = await requestSearXNG(buildSearchUrl(baseUrl, searchQuery, timeRange), "text/html", options);
	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(`SearXNG HTML search error ${response.status}: ${errorText.slice(0, 300)}`);
	}

	const { parseHTML } = await import("linkedom");
	const { document } = parseHTML(await response.text());
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const container of document.querySelectorAll("article.result, .result")) {
		const classes = container.classList;
		if (classes?.contains("result--ad") || classes?.contains("result-no-result") || classes?.contains("no-results")) continue;
		const anchor = container.querySelector("a.url_header") ?? container.querySelector("h3 a") ?? container.querySelector("a[href]");
		const href = anchor?.getAttribute("href")?.trim() ?? "";
		if (!href) continue;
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
	return { status: response.status, results, answers: [] };
}

export async function searchWithSearXNG(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
	const baseUrl = requireBaseUrl();
	const numResults = normalizeSearchResultCount(options.numResults);
	const filters = normalizeDomainFilters(options.domainFilter);
	const searchQuery = buildSearXNGQuery(query, filters);
	const timeRange = mapTimeRange(options.recencyFilter);
	const activityId = activityMonitor.logStart({ type: "api", query: searchQuery });

	try {
		if (!isHTMLOnly(baseUrl)) {
			try {
				const page = await searchSearXNGJSON(baseUrl, searchQuery, timeRange, filters, numResults, options);
				activityMonitor.logComplete(activityId, page.status);
				return { answer: answerText(page.results, page.answers), results: page.results };
			} catch (err) {
				if (!(err instanceof JSONDisabledError)) throw err;
				// Cache it so later searches skip the JSON request entirely.
				rememberJSONDisabled(baseUrl);
			}
		}

		const page = await searchSearXNGHTML(baseUrl, searchQuery, timeRange, filters, numResults, options);
		activityMonitor.logComplete(activityId, page.status);
		return { answer: answerText(page.results), results: page.results };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (message.toLowerCase().includes("abort")) activityMonitor.logComplete(activityId, 0);
		else activityMonitor.logError(activityId, message);
		throw err;
	}
}
