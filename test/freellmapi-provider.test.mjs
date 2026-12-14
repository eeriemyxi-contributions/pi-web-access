import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const freellmapiModuleUrl = new URL("../freellmapi.ts", import.meta.url).href;
const searchModuleUrl = new URL("../gemini-search.ts", import.meta.url).href;

const API_KEY = "freellmapi-test-key-abc123";

const ENGINES = {
	object: "list",
	data: [
		{ id: "tavily-search", object: "search_engine", provider: "tavily", name: "Tavily", available: true },
		{ id: "exa-search", object: "search_engine", provider: "exa", name: "Exa", available: false },
		{ id: "", object: "search_engine", provider: "broken", name: "Broken", available: true },
	],
};

const SEARCH_BODY = {
	query: "node release",
	results: [
		{ title: " Node 24 ", url: "https://example.com/node", content: "Node   24 ships\n\nLTS", score: 0.87 },
		{ title: "Again", url: "https://example.com/node", content: "duplicate" },
		{ title: "", url: "https://example.net/untitled", content: "" },
		{ title: "File", url: "file:///tmp/result", content: "skipped" },
		{ title: "Off domain", url: "https://other.test/page", content: "filtered" },
	],
	provider: "tavily",
	engine: "tavily-search",
};

const CLEARED_ENVIRONMENT = [
	"PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "FREELLMAPI_API_KEY", "FREELLMAPI_BASE_URL",
	"OPENAI_API_KEY", "BRAVE_API_KEY", "PARALLEL_API_KEY", "TINYFISH_API_KEY", "SEARCHINFINITY_API_KEY",
	"QUERIT_API_KEY", "TAVILY_API_KEY", "FIRECRAWL_API_KEY", "JINA_API_KEY", "KAGI_API_KEY",
	"BOCHA_API_KEY", "OLLAMA_API_KEY", "SEARXNG_BASE_URL", "EXA_API_KEY", "PERPLEXITY_API_KEY",
	"GEMINI_API_KEY", "CERAMIC_API_KEY", "DEEPSEEK_API_KEY", "LINKUP_API_KEY", "KEENABLE_API_KEY",
];

async function withHome(config, run) {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-freellmapi-"));
	try {
		await writeFile(join(home, "web-search.json"), JSON.stringify(config) + "\n", "utf8");
		return await run(home);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

function runChild(script, env = {}) {
	const childEnv = { ...process.env };
	for (const key of CLEARED_ENVIRONMENT) delete childEnv[key];
	Object.assign(childEnv, env);
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		input: script,
		encoding: "utf8",
		env: childEnv,
		maxBuffer: 4 * 1024 * 1024,
	});
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout.trim().split("\n").pop());
}

const PRELUDE = `
	const enginesBody = ${JSON.stringify(JSON.stringify(ENGINES))};
	const searchBody = ${JSON.stringify(JSON.stringify(SEARCH_BODY))};
	const calls = [];
	const routes = [];
	function route(matcher, handler) { routes.push({ matcher, handler }); }
	function response(body, status = 200) { return new Response(body, { status, headers: { "content-type": "application/json" } }); }
	globalThis.fetch = async (url, init = {}) => {
		const target = String(url);
		const entry = { url: target, init };
		calls.push(entry);
		for (const { matcher, handler } of routes) {
			if (matcher(entry)) return handler(entry);
		}
		throw new Error("Unexpected fetch " + target);
	};
`;

test("automatic routing sends one engine-less request and normalizes results", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url === "http://localhost:3001/v1/search", () => response(searchBody));
		const { searchWithFreeLLMAPI, isFreeLLMAPIAvailable } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const result = await searchWithFreeLLMAPI("node release", { numResults: 50 });
		console.log(JSON.stringify({ available: isFreeLLMAPIAvailable(), calls: calls.map(c => ({ url: c.url, method: c.init.method, headers: c.init.headers, body: JSON.parse(c.init.body) })), result }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.equal(output.available, true);
	assert.equal(output.calls.length, 1);
	const [call] = output.calls;
	assert.equal(call.url, "http://localhost:3001/v1/search");
	assert.equal(call.method, "POST");
	assert.equal(call.headers.Authorization, `Bearer ${API_KEY}`);
	assert.equal(call.headers["Content-Type"], "application/json");
	// No engine, topic, or include_answer unless asked for: the gateway routes the search itself.
	assert.deepEqual(call.body, { query: "node release", max_results: 20 });

	const [node, untitled, ...rest] = output.result.results;
	assert.deepEqual(node, { title: "Node 24", url: "https://example.com/node", snippet: "Node 24 ships LTS", score: 0.87 });
	assert.deepEqual(untitled, { title: "Source 2", url: "https://example.net/untitled", snippet: "" });
	// A file: URL is dropped; the other http result is kept.
	assert.deepEqual(rest, [{ title: "Off domain", url: "https://other.test/page", snippet: "filtered" }]);
	assert.match(output.result.answer, /Source: Node 24 \(https:\/\/example\.com\/node\)/);
	assert.match(output.result.answer, /Engine: tavily \/ tavily-search/);
}));

test("explicit engine selection validates against the catalog and sends the id", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search/engines"), () => response(enginesBody));
		route(({ url }) => url.endsWith("/search"), () => response(searchBody));
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const first = await searchWithFreeLLMAPI("node release", { engine: "tavily-search", numResults: 3 });
		const second = await searchWithFreeLLMAPI("node release again", { engine: "tavily-search", numResults: 2 });
		console.log(JSON.stringify({ calls: calls.map(c => ({ url: c.url, method: c.init.method, body: c.init.body ? JSON.parse(c.init.body) : null })), first, second }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.deepEqual(output.calls.map(call => [call.method, call.url]), [
		["GET", "http://localhost:3001/v1/search/engines"],
		["POST", "http://localhost:3001/v1/search"],
		["POST", "http://localhost:3001/v1/search"],
	]);
	assert.deepEqual(output.calls[1].body, { query: "node release", max_results: 3, engine: "tavily-search" });
	// The catalog is cached for a minute, so the second search does not list engines again.
	assert.deepEqual(output.calls[2].body, { query: "node release again", max_results: 2, engine: "tavily-search" });
	assert.equal(output.first.results.length > 0, true);
	assert.equal(output.second.results.length > 0, true);
}));

test("engine discovery returns the catalog without searching, and marks unusable engines", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search/engines"), () => response(enginesBody));
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const result = await searchWithFreeLLMAPI("ignored", { engine: "list" });
		console.log(JSON.stringify({ calls: calls.map(c => c.url), result }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.deepEqual(output.calls, ["http://localhost:3001/v1/search/engines"]);
	assert.deepEqual(output.result.results, []);
	assert.match(output.result.answer, /tavily-search \(tavily · Tavily\): available/);
	assert.match(output.result.answer, /exa-search \(exa · Exa\): unavailable/);
	assert.doesNotMatch(output.result.answer, /broken/);
	assert.match(output.result.answer, /omit it to let the gateway route/);
}));

test("unknown and unavailable engines fail with the usable ids and never search another engine", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search/engines"), () => response(enginesBody));
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const errors = [];
		for (const engine of ["bogus-search", "exa-search"]) {
			try { await searchWithFreeLLMAPI("q", { engine }); } catch (err) { errors.push(err.message); }
		}
		console.log(JSON.stringify({ errors, calls: calls.map(c => c.url) }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.equal(output.calls.filter(url => url.endsWith("/search")).length, 0);
	assert.match(output.errors[0], /Unknown FreeLLMAPI engine "bogus-search"\. Available engines: tavily-search/);
	assert.match(output.errors[1], /FreeLLMAPI engine "exa-search" is currently unavailable\. Available engines: tavily-search/);
}));

test("a pinned engine passes through when the catalog cannot be fetched", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search/engines"), () => response("gateway exploded", 502));
		route(({ url }) => url.endsWith("/search"), () => response(searchBody));
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const result = await searchWithFreeLLMAPI("q", { engine: "tavily-search" });
		console.log(JSON.stringify({ calls: calls.map(c => c.url), bodies: calls.filter(c => c.url.endsWith("/search")).map(c => JSON.parse(c.init.body)), count: result.results.length }));
	`, { PI_CODING_AGENT_DIR: home });

	// Discovery is advisory: the search still runs with the requested id.
	assert.deepEqual(output.bodies, [{ query: "q", max_results: 5, engine: "tavily-search" }]);
	assert.equal(output.count, 3);
}));

test("news topic and generated answers reach the request and keep their sources", () => withHome({ freellmapiApiKey: API_KEY, freellmapiTopic: "news", freellmapiIncludeAnswer: true }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search"), () => response(JSON.stringify({ ...JSON.parse(searchBody), answer: "Node 24 is the current LTS." })));
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const result = await searchWithFreeLLMAPI("node lts", { numResults: 5 });
		const override = await searchWithFreeLLMAPI("node lts", { numResults: 5, topic: "general" });
		console.log(JSON.stringify({ bodies: calls.map(c => JSON.parse(c.init.body)), result, overrideAnswer: override.answer }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.deepEqual(output.bodies[0], { query: "node lts", max_results: 5, topic: "news", include_answer: true });
	assert.deepEqual(output.bodies[1], { query: "node lts", max_results: 5, topic: "general", include_answer: true });
	assert.match(output.result.answer, /^Node 24 is the current LTS\./);
	assert.match(output.result.answer, /Source: Node 24 \(https:\/\/example\.com\/node\)/);
}));

test("domain filters are applied locally with request headroom", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search"), () => response(searchBody));
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const included = await searchWithFreeLLMAPI("node", { numResults: 5, domainFilter: ["example.com"] });
		const excluded = await searchWithFreeLLMAPI("node", { numResults: 5, domainFilter: ["-example.net"] });
		const missed = await searchWithFreeLLMAPI("node", { numResults: 5, domainFilter: ["nowhere.test"] });
		console.log(JSON.stringify({ bodies: calls.map(c => JSON.parse(c.init.body)), urls: [included.results.map(r => r.url), excluded.results.map(r => r.url), missed.results.map(r => r.url)] }));
	`, { PI_CODING_AGENT_DIR: home });

	// FreeLLMAPI has no domain parameter, so only the count gets headroom.
	assert.deepEqual(output.bodies[0], { query: "node", max_results: 10 });
	assert.deepEqual(output.urls[0], ["https://example.com/node"]);
	assert.deepEqual(output.urls[1], ["https://example.com/node", "https://other.test/page"]);
	assert.deepEqual(output.urls[2], []);
}));

test("empty and malformed responses are handled", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		const responses = [
			() => response(JSON.stringify({ query: "q", results: [], provider: "tavily", engine: "tavily-search" })),
			() => response(JSON.stringify({ query: "q" })),
			() => response("<html>not json</html>"),
		];
		const errors = [];
		let empty;
		for (const [index, handler] of responses.entries()) {
			routes.length = 0;
			route(({ url }) => url.endsWith("/search"), handler);
			const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
			try {
				const result = await searchWithFreeLLMAPI("q");
				if (index === 0) empty = result;
			} catch (err) { errors.push(err.message); }
		}
		console.log(JSON.stringify({ empty, errors }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.deepEqual(output.empty, { answer: "", results: [] });
	assert.match(output.errors[0], /FreeLLMAPI returned invalid response: expected a results array/);
	assert.match(output.errors[1], /FreeLLMAPI returned invalid response: invalid JSON/);
}));

test("authentication failures, rate limits, and gateway outages surface as classified errors", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const errors = [];
		for (const [handler, label] of [
			[() => response(JSON.stringify({ error: { message: "bad key " + ${JSON.stringify(API_KEY)} } }), 401), "auth"],
			[() => response(JSON.stringify({ error: { message: "slow down" } }), 429), "rate"],
			[() => response("upstream down", 503), "outage"],
			[() => { throw new TypeError("fetch failed"); }, "network"],
			[() => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); }, "timeout"],
			[() => response(JSON.stringify({ error: { message: "unknown search engine 'x'" } }), 400), "engine"],
		]) {
			routes.length = 0;
			route(({ url }) => url.endsWith("/search"), handler);
			try { await searchWithFreeLLMAPI("q"); errors.push({ label, message: "no error" }); }
			catch (err) { errors.push({ label, message: err.message }); }
		}
		console.log(JSON.stringify({ errors }));
	`, { PI_CODING_AGENT_DIR: home });

	const byLabel = Object.fromEntries(output.errors.map(({ label, message }) => [label, message]));
	assert.match(byLabel.auth, /FreeLLMAPI error 401/);
	assert.doesNotMatch(byLabel.auth, new RegExp(API_KEY));
	assert.match(byLabel.auth, /\[redacted\]/);
	assert.match(byLabel.rate, /FreeLLMAPI error 429: slow down \(gateway rate limit or exhausted engine quota\)/);
	assert.match(byLabel.outage, /FreeLLMAPI error 503: upstream down/);
	assert.match(byLabel.network, /fetch failed/);
	assert.match(byLabel.timeout, /FreeLLMAPI request timed out after 45s/);
	assert.match(byLabel.engine, /FreeLLMAPI error 400: unknown search engine 'x'/);
}));

test("cancellation stops the request and reports an abort", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search"), ({ init }) => new Promise((_, reject) => {
			init.signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
		}));
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		const controller = new AbortController();
		const pending = searchWithFreeLLMAPI("q", { signal: controller.signal });
		setTimeout(() => controller.abort(), 20);
		let error;
		try { await pending; } catch (err) { error = err.message; }
		console.log(JSON.stringify({ error }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.equal(output.error, "Aborted");
}));

test("a gateway outage falls through to another configured provider", () => withHome({
	freellmapiApiKey: API_KEY,
	tavilyApiKey: "tavily-test-key",
	searchRouting: { providers: ["freellmapi", "tavily"], fallbackOn: ["transient", "network"] },
}, (home) => {
	const output = runChild(`${PRELUDE}
		const freellmapiKey = ${JSON.stringify(API_KEY)};
		route(({ url }) => url.endsWith("/search/engines"), () => response(enginesBody));
		route(({ url }) => url === "http://localhost:3001/v1/search", () => response("gateway down", 503));
		route(({ url }) => url === "https://api.tavily.com/search", () => response(JSON.stringify({ results: [{ title: "Tavily", url: "https://example.com/tavily", content: "answer" }] })));
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		const result = await search("node release", { numResults: 3 });
		console.log(JSON.stringify({ provider: result.provider, urls: result.results.map(r => r.url), calls: calls.map(c => c.url) }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.equal(output.provider, "tavily");
	assert.deepEqual(output.urls, ["https://example.com/tavily"]);
	assert.deepEqual(output.calls, [
		"http://localhost:3001/v1/search",
		"https://api.tavily.com/search",
	]);
}));

test("an invalid base URL makes the provider unavailable", () => withHome({ freellmapiApiKey: API_KEY, freellmapiBaseUrl: "https://user:pass@example.com/v1" }, (home) => {
	const output = runChild(`${PRELUDE}
		const { isFreeLLMAPIAvailable } = await import(${JSON.stringify(freellmapiModuleUrl)});
		let error;
		try { const { getFreeLLMAPIBaseUrl } = await import(${JSON.stringify(freellmapiModuleUrl)}); getFreeLLMAPIBaseUrl(); }
		catch (err) { error = err.message; }
		console.log(JSON.stringify({ available: isFreeLLMAPIAvailable(), error }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.equal(output.available, false);
	assert.match(output.error, /freellmapiBaseUrl in .*web-search\.json must not include credentials/);
}));

test("FREELLMAPI_API_KEY and FREELLMAPI_BASE_URL override the config file", () => withHome({ freellmapiApiKey: "config-key", freellmapiBaseUrl: "http://localhost:3001/v1" }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search/engines"), () => response(enginesBody));
		route(({ url }) => url.endsWith("/search"), () => response(searchBody));
		const { searchWithFreeLLMAPI } = await import(${JSON.stringify(freellmapiModuleUrl)});
		await searchWithFreeLLMAPI("q", { engine: "tavily-search" });
		console.log(JSON.stringify({ calls: calls.map(c => ({ url: c.url, authorization: c.init.headers?.Authorization })) }));
	`, { PI_CODING_AGENT_DIR: home, FREELLMAPI_API_KEY: "env-key", FREELLMAPI_BASE_URL: "http://127.0.0.1:4000/v1" });

	assert.deepEqual(output.calls.map(call => [call.url, call.authorization]), [
		["http://127.0.0.1:4000/v1/search/engines", "Bearer env-key"],
		["http://127.0.0.1:4000/v1/search", "Bearer env-key"],
	]);
}));

test("the web_search tool arguments reach FreeLLMAPI through the shared core", () => withHome({ freellmapiApiKey: API_KEY }, (home) => {
	const output = runChild(`${PRELUDE}
		route(({ url }) => url.endsWith("/search/engines"), () => response(enginesBody));
		route(({ url }) => url.endsWith("/search"), () => response(searchBody));
		const { createStandaloneWebToolCore } = await import(${JSON.stringify(new URL("../web-tool-core.ts", import.meta.url).href)});
		const core = createStandaloneWebToolCore();
		const result = await core.webSearch({ query: "node release", provider: "freellmapi", engine: "tavily-search", topic: "news", numResults: 4 });
		const listed = await core.webSearch({ query: "engines", provider: "freellmapi", engine: "list" });
		console.log(JSON.stringify({ bodies: calls.filter(c => c.url.endsWith("/search")).map(c => JSON.parse(c.init.body)), text: result.content[0].text, listed: listed.content[0].text, isError: result.isError ?? null }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.equal(output.isError, null);
	assert.deepEqual(output.bodies, [{ query: "node release", max_results: 4, topic: "news", engine: "tavily-search" }]);
	assert.match(output.text, /https:\/\/example\.com\/node/);
	assert.match(output.listed, /tavily-search/);
}));

test("a missing key fails before any request and names both sources", () => withHome({}, (home) => {
	const output = runChild(`${PRELUDE}
		const { searchWithFreeLLMAPI, isFreeLLMAPIAvailable } = await import(${JSON.stringify(freellmapiModuleUrl)});
		let error;
		try { await searchWithFreeLLMAPI("q"); } catch (err) { error = err.message; }
		console.log(JSON.stringify({ available: isFreeLLMAPIAvailable(), error, calls: calls.length }));
	`, { PI_CODING_AGENT_DIR: home });

	assert.equal(output.available, false);
	assert.equal(output.calls, 0);
	assert.match(output.error, /FreeLLMAPI API key not found/);
	assert.match(output.error, /FREELLMAPI_API_KEY/);
}));
