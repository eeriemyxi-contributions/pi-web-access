#!/usr/bin/env node
// Finds public SearXNG instances from passive sources, then checks each one once.
//
// Where the candidates come from (no scanning, no guessing hostnames, no port
// sweeps — every source is a public list somebody else already published):
//
//   urlscan   Public urlscan.io dataset: pages whose <title> is "SearXNG", i.e.
//             hosts that a browser actually visited and that identify themselves.
//   searx.space  The instances that opted in to the official public-instance list
//             (their operators asked to be listed).
//   github    Repositories tagged `topic:searxng` with a homepage set — mostly
//             self-hosters who publish their own instance.
//
// Each candidate gets at most two requests: `GET /` to confirm it is SearXNG, then
// one `GET /search` (JSON first, HTML second) to see whether it answers. No retries,
// no query floods, requests are spaced by a shared concurrency limit, and 429 is
// reported instead of retried. Queries go through a pool at runtime that backs off on
// rate limits, so this script is the only place that touches an unknown instance.
//
// Usage:
//   node scripts/find-searxng-instances.mjs                 # check all sources
//   node scripts/find-searxng-instances.mjs --source urlscan
//   node scripts/find-searxng-instances.mjs --limit 40 --json
//   node scripts/find-searxng-instances.mjs --write --top 5 # merge best into config
//
// Flags:
//   --source <list>     comma list of urlscan,searx.space,github (default all)
//   --limit <n>         check at most n candidates (default 120)
//   --concurrency <n>   parallel checks (default 4)
//   --timeout <ms>      per-request timeout (default 8000)
//   --probe <text>      search query used to test an instance (default "node.js")
//   --engines <list>    comma list sent as `engines=` (e.g. "duckduckgo,google cse");
//                       useful to test an instance without an engine that emits junk
//   --top <n>           with --write: keep at most n new instances (default 0 = every
//                       working one); the pool ranks them at runtime anyway
//   --json              machine-readable output
//   --write             merge the working instances into searxngBaseUrls
//   --config <path>     config file to write (default: pi's web-search.json)
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const USER_AGENT = "pi-web-access-discovery/1.0 (+https://github.com/nicobailon/pi-web-access)";
const DEFAULT_PROBE = "node.js";
/** Hosts that are directories or documentation, never instances. */
const SKIP_HOSTS = new Set(["searx.space", "searxng.org", "docs.searxng.org", "github.com", "urlscan.io", "www.searx.space"]);

function parseArgs(argv) {
	const options = {
		sources: ["urlscan", "searx.space", "github"],
		limit: 120,
		concurrency: 4,
		timeout: 8_000,
		probe: DEFAULT_PROBE,
		engines: "",
		top: 0,
		json: false,
		write: false,
		config: undefined,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => {
			const next = argv[++i];
			if (next === undefined) throw new Error(`${arg} needs a value`);
			return next;
		};
		switch (arg) {
			case "--source": options.sources = value().split(",").map(name => name.trim()).filter(Boolean); break;
			case "--limit": options.limit = Number(value()); break;
			case "--concurrency": options.concurrency = Math.max(1, Number(value())); break;
			case "--timeout": options.timeout = Math.max(1_000, Number(value())); break;
			case "--probe": options.probe = value(); break;
			case "--engines": options.engines = value().split(",").map(name => name.trim()).filter(Boolean).join(","); break;
			case "--top": options.top = Math.max(0, Number(value())); break;
			case "--config": options.config = value(); break;
			case "--json": options.json = true; break;
			case "--write": options.write = true; break;
			case "--help":
			case "-h": printHelp(); process.exit(0);
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}
	if (!Array.isArray(options.sources) || options.sources.length === 0) throw new Error("--source needs at least one source");
	if (!Number.isFinite(options.limit) || options.limit < 1) throw new Error("--limit must be a positive number");
	return options;
}

function printHelp() {
	process.stdout.write(readFileSync(new URL(import.meta.url), "utf-8").split("\n").slice(0, 34).join("\n") + "\n");
}

function configPath(explicit) {
	if (explicit) return explicit;
	const explicitDir = process.env.PI_CODING_AGENT_DIR;
	const xdg = process.env.XDG_CONFIG_HOME;
	if (explicitDir) return join(explicitDir, "web-search.json");
	if (xdg && existsSync(join(xdg, "pi", "web-search.json"))) return join(xdg, "pi", "web-search.json");
	const agent = join(homedir(), ".pi", "agent", "web-search.json");
	if (existsSync(agent)) return agent;
	if (xdg) return join(xdg, "pi", "web-search.json");
	return join(homedir(), ".pi", "web-search.json");
}

async function fetchWithTimeout(url, { accept = "text/html", timeoutMs }) {
	const signal = AbortSignal.timeout(timeoutMs);
	const started = Date.now();
	try {
		const response = await fetch(url, {
			signal,
			redirect: "follow",
			headers: { "User-Agent": USER_AGENT, Accept: accept },
		});
		const body = await response.text();
		return { status: response.status, contentType: response.headers.get("content-type") ?? "", body, latencyMs: Date.now() - started };
	} catch (err) {
		return { status: 0, contentType: "", body: "", latencyMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) };
	}
}

function normalizeCandidate(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	let urlText = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	try {
		const url = new URL(urlText);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		if (url.username || url.password) return null;
		const host = url.hostname.toLowerCase();
		if (!host.includes(".") && host !== "localhost") return null;
		if (SKIP_HOSTS.has(host)) return null;
		url.pathname = "";
		url.search = "";
		url.hash = "";
		return { baseUrl: url.toString().replace(/\/+$/, ""), host };
	} catch {
		return null;
	}
}

async function candidatesFromUrlscan(options) {
	const queries = ['page.title:"SearXNG"', "page.title:searx"];
	const found = [];
	for (const query of queries) {
		const url = `https://urlscan.io/api/v1/search/?q=${encodeURIComponent(query)}&size=100`;
		const result = await fetchWithTimeout(url, { accept: "application/json", timeoutMs: 20_000 });
		if (result.status !== 200) {
			report(`urlscan ${query}: HTTP ${result.status || result.error}`);
			continue;
		}
		let parsed;
		try {
			parsed = JSON.parse(result.body);
		} catch {
			report(`urlscan ${query}: unparseable response`);
			continue;
		}
		for (const entry of parsed.results ?? []) {
			const page = entry.page ?? {};
			const task = entry.task ?? {};
			found.push(page.domain ?? task.domain ?? page.url ?? task.url);
			if (found.length >= options.limit * 3) break;
		}
		await sleep(1_000);
	}
	return found;
}

async function candidatesFromSearxSpace(options) {
	const result = await fetchWithTimeout("https://searx.space/data/instances.json", { accept: "application/json", timeoutMs: 30_000 });
	if (result.status !== 200) {
		report(`searx.space: HTTP ${result.status || result.error}`);
		return [];
	}
	let parsed;
	try {
		parsed = JSON.parse(result.body);
	} catch {
		report("searx.space: unparseable response");
		return [];
	}
	const found = [];
	for (const [url, info] of Object.entries(parsed.instances ?? {})) {
		if (!info || typeof info !== "object") continue;
		if (info.network_type !== "normal") continue;
		if ((info.http ?? {}).status_code !== 200) continue;
		found.push(url);
		if (found.length >= options.limit * 3) break;
	}
	return found;
}

async function candidatesFromGithub(options) {
	const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
	const headers = { Accept: "application/vnd.github+json", "User-Agent": USER_AGENT };
	if (token) headers.Authorization = `Bearer ${token}`;
	const found = [];
	for (const query of ["topic:searxng", "searxng in:name,description"]) {
		const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=50`;
		try {
			const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
			if (!response.ok) {
				report(`github ${query}: HTTP ${response.status}${response.status === 403 ? " (set GITHUB_TOKEN for a higher limit)" : ""}`);
				continue;
			}
			const parsed = await response.json();
			for (const repo of parsed.items ?? []) {
				if (repo.homepage) found.push(repo.homepage);
			}
		} catch (err) {
			report(`github ${query}: ${err instanceof Error ? err.message : String(err)}`);
		}
		await sleep(1_000);
	}
	return found;
}

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function report(message) {
	if (!process.stdout.isTTY) return;
	process.stderr.write(`[discovery] ${message}\n`);
}

/** True when the page is a SearXNG landing page (title, generator meta, or footer). */
function looksLikeSearxng(body) {
	const head = body.slice(0, 20_000).toLowerCase();
	if (/<title>[^<]*searx/.test(head)) return true;
	if (/name=["']generator["'][^>]*content=["'][^"']*searxng/.test(head)) return true;
	return head.includes("powered by <a href=\"https://searxng") || head.includes("searxng — a privacy-respecting");
}

const WALL_PATTERN = /anubis|substation|checking your browser|just a moment|verifying your browser|javascript required|enable javascript|captcha/i;
const RESULT_ARTICLE = /<article[^>]*class="[^"]*result/gi;
/** A result URL that does not resolve to a real host (Brave's `/go/v1/...` click stubs). */
const BAD_URL = /^(?!https?:\/\/[^/]).*/i;

function resultQuery(options) {
	const query = `q=${encodeURIComponent(options.probe)}`;
	return options.engines ? `${query}&engines=${encodeURIComponent(options.engines)}` : query;
}

async function checkInstance(baseUrl, options) {
	const home = await fetchWithTimeout(`${baseUrl}/`, { timeoutMs: options.timeout });
	if (home.status === 429) return { baseUrl, mode: "rate-limited", status: 429, latencyMs: home.latencyMs };
	if (home.status !== 200) return { baseUrl, mode: `http-${home.status || "error"}`, status: home.status, latencyMs: home.latencyMs, note: home.error };
	if (!looksLikeSearxng(home.body)) return { baseUrl, mode: "not-searxng", status: home.status, latencyMs: home.latencyMs };

	const query = resultQuery(options);
	const json = await fetchWithTimeout(`${baseUrl}/search?${query}&format=json`, { accept: "application/json", timeoutMs: options.timeout });
	// Some instances answer the JSON request with the HTML page or a 403 gate; both mean
	// "no JSON", and the HTML page is checked next. A 429 stops here: do not retry a host
	// that just told you to back off.
	if (json.status === 429) return { baseUrl, mode: "rate-limited", status: 429, latencyMs: json.latencyMs };
	if (json.status === 200 && /json/i.test(json.contentType)) {
		try {
			const parsed = JSON.parse(json.body);
			const all = Array.isArray(parsed.results) ? parsed.results : [];
			const usable = all.filter(entry => !BAD_URL.test(String(entry?.url ?? "")));
			if (usable.length > 0) {
				const junk = all.length - usable.length;
				return { baseUrl, mode: "json", status: 200, count: usable.length, junk, engines: [...new Set(all.map(entry => entry?.engine).filter(Boolean))], latencyMs: json.latencyMs };
			}
		} catch {
			// fall through to HTML
		}
	}

	const html = await fetchWithTimeout(`${baseUrl}/search?${query}`, { timeoutMs: options.timeout });
	if (html.status === 429) return { baseUrl, mode: "rate-limited", status: 429, latencyMs: html.latencyMs };
	if (html.status !== 200) return { baseUrl, mode: `http-${html.status || "error"}`, status: html.status, latencyMs: html.latencyMs, note: html.error };
	const count = (html.body.match(RESULT_ARTICLE) ?? []).length;
	if (count > 0) return { baseUrl, mode: "html", status: 200, count, latencyMs: html.latencyMs };
	if (WALL_PATTERN.test(html.body.slice(0, 20_000))) return { baseUrl, mode: "walled", status: 200, latencyMs: html.latencyMs };
	return { baseUrl, mode: "empty", status: 200, latencyMs: html.latencyMs };
}

async function mapWithConcurrency(items, concurrency, worker) {
	const results = new Array(items.length);
	let index = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (index < items.length) {
			const current = index++;
			results[current] = await worker(items[current]);
		}
	});
	await Promise.all(workers);
	return results;
}

function rank(a, b) {
	const modeRank = (entry) => entry.mode === "json" ? 0 : entry.mode === "html" ? 1 : 2;
	const junkRank = (entry) => (entry.junk ?? 0) > 0 ? 1 : 0;
	return modeRank(a) - modeRank(b) || junkRank(a) - junkRank(b) || a.latencyMs - b.latencyMs;
}

function readConfig(path) {
	if (!existsSync(path)) return {};
	const raw = readFileSync(path, "utf-8");
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch (err) {
		throw new Error(`cannot parse ${path}: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function currentBaseUrls(config) {
	const values = [];
	const add = (value) => {
		if (typeof value === "string" && value.trim() && !values.includes(value.trim())) values.push(value.trim().replace(/\/+$/, ""));
		if (Array.isArray(value)) for (const entry of value) add(entry);
	};
	add(config.searxngBaseUrls);
	add(config.searxngBaseUrl);
	return values;
}

function writeConfig(path, config, working, top) {
	const existing = currentBaseUrls(config);
	const merged = [...existing];
	for (const entry of working) {
		if (top > 0 && merged.length >= existing.length + top) break;
		if (!merged.includes(entry.baseUrl)) merged.push(entry.baseUrl);
	}
	if (merged.length === existing.length) {
		report("nothing to write: no new working instance found");
		return { path, written: false, baseUrls: existing };
	}
	if (existsSync(path)) {
		copyFileSync(path, `${path}.bak`);
		mkdirSync(dirname(path), { recursive: true });
	}
	const next = { ...config, searxngBaseUrls: merged };
	delete next.searxngBaseUrl;
	writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
	try {
		// Keep credentials and instance lists private.
		chmodSync(path, 0o600);
	} catch {
		// Best effort on platforms without POSIX permissions.
	}
	return { path, written: true, baseUrls: merged };
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const collected = [];
	for (const source of options.sources) {
		if (source === "urlscan") collected.push(...await candidatesFromUrlscan(options));
		else if (source === "searx.space") collected.push(...await candidatesFromSearxSpace(options));
		else if (source === "github") collected.push(...await candidatesFromGithub(options));
		else throw new Error(`unknown source: ${source} (use urlscan, searx.space, github)`);
	}

	const seen = new Set();
	const candidates = [];
	for (const raw of collected) {
		const candidate = normalizeCandidate(raw);
		if (!candidate || seen.has(candidate.baseUrl)) continue;
		seen.add(candidate.baseUrl);
		candidates.push(candidate);
		if (candidates.length >= options.limit) break;
	}
	report(`checking ${candidates.length} candidate(s) from ${options.sources.join(", ")}`);

	const results = await mapWithConcurrency(candidates, options.concurrency, candidate => checkInstance(candidate.baseUrl, options));
	results.sort(rank);

	const working = results.filter(entry => entry.mode === "json" || entry.mode === "html");
	const summary = {
		checked: results.length,
		working: working.length,
		json: working.filter(entry => entry.mode === "json").length,
		html: working.filter(entry => entry.mode === "html").length,
		instances: working,
		failures: results.filter(entry => entry.mode !== "json" && entry.mode !== "html"),
	};

	if (options.json) {
		process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
	} else {
		process.stdout.write(`${summary.working} working of ${summary.checked} checked (${summary.json} JSON, ${summary.html} HTML-only; ${working.filter(entry => (entry.junk ?? 0) > 0).length} with junk URLs)\n\n`);
		for (const entry of working) {
			const junk = (entry.junk ?? 0) > 0 ? ` (+${entry.junk} junk)` : "";
			process.stdout.write(`${entry.mode === "json" ? "json" : "html"}  ${String(entry.latencyMs).padStart(5)}ms  ${String(entry.count).padStart(3)} results${junk}  ${entry.baseUrl}\n`);
		}
		if (working.length === 0) {
			process.stdout.write("No working instance found; try --limit more, or --source searx.space for opted-in instances.\n");
		}
	}

	if (options.write) {
		const path = configPath(options.config);
		const outcome = writeConfig(path, readConfig(path), working, options.top);
		if (!options.json) {
			process.stdout.write(outcome.written
				? `\nWrote ${outcome.baseUrls.length} instance(s) to ${outcome.path} (backup: ${outcome.path}.bak)\n`
				: `\nNo config change for ${outcome.path}\n`);
		}
	}
}

main().catch(err => {
	process.stderr.write(`find-searxng-instances: ${err instanceof Error ? err.message : String(err)}\n`);
	process.exit(1);
});
