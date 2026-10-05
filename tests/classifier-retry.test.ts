import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	DEFAULT_CLASSIFIER_RETRY,
	buildClassifierActionMessage,
	buildEffectiveConfigFromSources,
	classifierRetryDelayMs,
	classifyInStages,
	classifyWithRetry,
	createTransportProbe,
	describeErrorChain,
	isNonRetryableClassifierError,
	validateSettingsFile,
	waitForClassifierRetry,
} from "../extensions/auto-mode.ts";
import type { ClassifierIoAttempt } from "../extensions/auto-mode.ts";

const VALID_ALLOW = '{"decision":"allow","tier":"allow","reason":"read-only"}';

function assistantWith(text: string, stopReason = "stop", errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "test",
		provider: "test",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason,
		timestamp: Date.now(),
		...(errorMessage === undefined ? {} : { errorMessage }),
	} satisfies AssistantMessage;
}

/** fakeComplete that also accepts Error entries, which are thrown. */
function fakeCompleteOrThrow(responses: Array<AssistantMessage | Error>) {
	let calls = 0;
	const fn = async () => {
		const item = responses[Math.min(calls, responses.length - 1)];
		calls += 1;
		if (item instanceof Error) throw item;
		return item;
	};
	return { fn: fn as never, callCount: () => calls };
}

/** fakeComplete that never resolves until the request signal aborts. */
function fakeCompleteHangingThen(responses: Array<AssistantMessage | Error>) {
	let calls = 0;
	const fn = async (
		_model: unknown,
		_prompt: unknown,
		options: { signal?: AbortSignal },
	) => {
		const index = calls;
		calls += 1;
		const item = responses[Math.min(index, responses.length - 1)];
		if (item instanceof Error && item.message === "__hang__") {
			return new Promise<never>((_resolve, reject) => {
				options.signal?.addEventListener(
					"abort",
					() => reject(options.signal?.reason ?? new Error("aborted")),
					{ once: true },
				);
			});
		}
		if (item instanceof Error) throw item;
		return item;
	};
	return { fn: fn as never, callCount: () => calls };
}

const STAGE_PROMPT = {
	systemPrompt: "policy",
	contextMessage: {
		role: "user" as const,
		content: [{ type: "text" as const, text: "context" }],
		timestamp: 1,
	},
	actionMessage: buildClassifierActionMessage("exact action"),
};

const CLASSIFIER = { model: { provider: "test", id: "x" } } as never;

test("fast stage retries transient thrown errors with doubling backoff and recovers", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([
		new Error("500 Internal Server Error"),
		new Error("Request timed out."),
		assistantWith("0"),
	]);
	const attempts: ClassifierIoAttempt[] = [];
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 5 },
		onAttempt: (a) => attempts.push(a),
	});

	assert.equal(decision.decision, "allow");
	assert.equal(callCount(), 3);
	assert.equal(attempts.length, 3);
	assert.match(attempts[0]?.error ?? "", /500/);
	assert.equal(attempts[0]?.retryDelayMs, 5);
	assert.match(attempts[1]?.error ?? "", /timed out/);
	assert.equal(attempts[1]?.retryDelayMs, 10);
	assert.equal(attempts[2]?.retryDelayMs, undefined);
	assert.equal(attempts[2]?.response?.text, "0");
});

test("fast stage retries provider-reported error responses (stopReason error)", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([
		assistantWith("", "error", "upstream HTTP/2 stream failed"),
		assistantWith("0"),
	]);
	const attempts: ClassifierIoAttempt[] = [];
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
		onAttempt: (a) => attempts.push(a),
	});

	assert.equal(decision.decision, "allow");
	assert.equal(callCount(), 2);
	assert.equal(attempts[0]?.response?.errorMessage, "upstream HTTP/2 stream failed");
	assert.equal(attempts[0]?.retryDelayMs, 0);
});

test("fast stage fails closed immediately on a non-retryable auth error", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([new Error("401 Unauthorized")]);
	const attempts: ClassifierIoAttempt[] = [];
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
		onAttempt: (a) => attempts.push(a),
	});

	assert.equal(decision.decision, "block");
	assert.match(decision.reason, /Fast classifier failed.*401/);
	assert.equal(callCount(), 1);
	assert.equal(attempts[0]?.retryDelayMs, undefined);
});

test("fast stage fails closed after exhausting the transient retry budget", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([new Error("socket hang up")]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "block");
	assert.match(decision.reason, /fails closed.*socket hang up/);
	assert.equal(callCount(), 3);
});

test("maxAttempts of 1 disables transient retries", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([new Error("socket hang up"), assistantWith("0")]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 1, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "block");
	assert.equal(callCount(), 1);
});

test("classifier timeout is a transient error: the next attempt gets a fresh timeout budget", async () => {
	const { fn, callCount } = fakeCompleteHangingThen([
		new Error("__hang__"),
		assistantWith("0"),
	]);
	const attempts: ClassifierIoAttempt[] = [];
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		timeoutMs: 30,
		retry: { maxAttempts: 3, baseDelayMs: 0 },
		onAttempt: (a) => attempts.push(a),
	});

	assert.equal(decision.decision, "allow");
	assert.equal(callCount(), 2);
	assert.match(attempts[0]?.error ?? "", /timed out after 30 ms/);
	assert.equal(attempts[0]?.retryDelayMs, 0);
});

const OPENROUTER_SHARED_POOL_429 =
	'429 {"error":{"message":"Provider returned error","code":429,"metadata":{"raw":"qwen/qwen3.7-flash is temporarily rate-limited upstream. Please retry shortly, or add your own key to accumulate your rate limits.","provider_error_code":"insufficient_quota","limit_source":"upstream_provider_shared_pool"}}}';

test("fast stage retries a shared-pool 429 wrapped as insufficient_quota and recovers", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([
		assistantWith("", "error", OPENROUTER_SHARED_POOL_429),
		assistantWith("0"),
	]);
	const attempts: ClassifierIoAttempt[] = [];
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
		onAttempt: (a) => attempts.push(a),
	});

	assert.equal(decision.decision, "allow");
	assert.equal(callCount(), 2);
	assert.equal(attempts[0]?.retryDelayMs, 0);
});

test("fast stage retries a length-truncated response immediately and recovers", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([
		assistantWith("", "length"),
		assistantWith("0"),
	]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "allow");
	assert.equal(callCount(), 2);
});

test("fast stage never trusts a digit from a truncated response", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([assistantWith("0", "length")]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "block");
	assert.match(decision.reason, /truncated before producing a 0\/1 verdict/);
	assert.equal(callCount(), 2);
});

test("fast stage fails closed with a truncation reason after repeated length stops", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([assistantWith("", "length")]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "block");
	assert.match(decision.reason, /truncated before producing a 0\/1 verdict/);
	assert.equal(callCount(), 2);
});

test("fast stage retries a non-0/1 response once and recovers", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([
		assistantWith("maybe"),
		assistantWith("0"),
	]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "allow");
	assert.equal(callCount(), 2);
});

test("fast stage keeps failing closed on an aborted response without retrying", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([assistantWith("", "aborted")]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "block");
	assert.match(decision.reason, /aborted/);
	assert.equal(callCount(), 1);
});

test("detailed stage retries a transient error with backoff and recovers", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([
		assistantWith("1"),
		new Error("503 Service Unavailable"),
		assistantWith(VALID_ALLOW),
	]);
	const attempts: ClassifierIoAttempt[] = [];
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
		onAttempt: (a) => attempts.push(a),
	});

	assert.equal(decision.decision, "allow");
	assert.equal(callCount(), 3);
	assert.deepEqual(
		attempts.map((a) => a.stage),
		["fast", "detailed", "detailed"],
	);
});

test("detailed stage fails closed immediately on insufficient_quota", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([
		assistantWith("1"),
		assistantWith("", "error", "insufficient_quota: your account has run out"),
	]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "block");
	assert.match(decision.reason, /^Classifier failed.*insufficient_quota/);
	assert.equal(callCount(), 2);
});

test("detailed stage transient budget is independent of the fast stage's", async () => {
	const { fn, callCount } = fakeCompleteOrThrow([
		new Error("502 Bad Gateway"),
		new Error("502 Bad Gateway"),
		assistantWith("1"),
		new Error("502 Bad Gateway"),
		new Error("502 Bad Gateway"),
		assistantWith(VALID_ALLOW),
	]);
	const decision = await classifyInStages(fn, CLASSIFIER, STAGE_PROMPT, undefined, {
		sessionId: "s",
		retry: { maxAttempts: 3, baseDelayMs: 0 },
	});

	assert.equal(decision.decision, "allow");
	assert.equal(callCount(), 6);
});

test("aborting the signal during backoff fails closed promptly", async () => {
	const controller = new AbortController();
	const { fn, callCount } = fakeCompleteOrThrow([new Error("500 upstream blew up")]);
	setTimeout(() => controller.abort(), 5);
	const started = Date.now();
	const decision = await classifyWithRetry(
		fn,
		CLASSIFIER,
		{ systemPrompt: "s", messages: [] },
		controller.signal,
		{ retry: { maxAttempts: 3, baseDelayMs: 1000 } },
	);

	assert.equal(decision.decision, "block");
	assert.match(decision.reason, /abort/i);
	assert.ok(Date.now() - started < 500, "abort should end the backoff wait promptly");
	assert.equal(callCount(), 1);
});

test("default classifierRetry config is 3 attempts with 1s base delay", () => {
	const config = buildEffectiveConfigFromSources({});
	assert.deepEqual(config.classifierRetry, { maxAttempts: 3, baseDelayMs: 1000 });
	assert.deepEqual(config.classifierRetry, DEFAULT_CLASSIFIER_RETRY);
});

test("classifierRetry merges field-wise across scopes", () => {
	const config = buildEffectiveConfigFromSources({
		globalSettings: [{ autoMode: { classifierRetry: { maxAttempts: 5 } } }],
		projectLocalSettings: [{ autoMode: { classifierRetry: { baseDelayMs: 250 } } }],
	});
	assert.deepEqual(config.classifierRetry, { maxAttempts: 5, baseDelayMs: 250 });
});

test("invalid classifierRetry values fall back to defaults and surface diagnostics", () => {
	const config = buildEffectiveConfigFromSources({
		globalSettings: [
			{ autoMode: { classifierRetry: { maxAttempts: 0, baseDelayMs: "soon" } } } as never,
			{ autoMode: { classifierRetry: [1, 2] } } as never,
		],
	});
	assert.deepEqual(config.classifierRetry, DEFAULT_CLASSIFIER_RETRY);

	const diagnostics = validateSettingsFile(
		{
			autoMode: {
				classifierRetry: { maxAttempts: 0, baseDelayMs: "soon", bogus: 1 },
			},
		} as never,
		"test.json",
	);
	const retryDiagnostics = diagnostics.filter((d) => d.includes("classifierRetry"));
	assert.equal(retryDiagnostics.length, 3);
	assert.ok(retryDiagnostics.some((d) => d.includes("maxAttempts")));
	assert.ok(retryDiagnostics.some((d) => d.includes("baseDelayMs")));
	assert.ok(retryDiagnostics.some((d) => d.includes("bogus")));
	assert.equal(
		validateSettingsFile({ autoMode: { classifierRetry: [] } } as never, "t.json")
			.filter((d) => d.includes("classifierRetry must be an object")).length,
		1,
	);
});

test("retry helpers: blacklist matching and backoff math", () => {
	assert.equal(isNonRetryableClassifierError("HTTP 401 from provider"), true);
	assert.equal(isNonRetryableClassifierError("insufficient_quota"), true);
	// Transient markers override quota-flavored codes from proxy gateways.
	assert.equal(isNonRetryableClassifierError(OPENROUTER_SHARED_POOL_429), false);
	assert.equal(
		isNonRetryableClassifierError("insufficient_quota — temporarily rate-limited upstream"),
		false,
	);
	assert.equal(
		isNonRetryableClassifierError("quota exceeded, please retry shortly"),
		false,
	);
	assert.equal(isNonRetryableClassifierError("Unsupported parameter: temperature"), true);
	assert.equal(isNonRetryableClassifierError("该客户端不支持"), true);
	assert.equal(isNonRetryableClassifierError("500 Internal Server Error"), false);
	assert.equal(isNonRetryableClassifierError("Request timed out."), false);
	assert.equal(isNonRetryableClassifierError("Classifier request timed out after 20000 ms."), false);
	assert.equal(isNonRetryableClassifierError("socket hang up"), false);
	assert.equal(classifierRetryDelayMs(1, 1000), 1000);
	assert.equal(classifierRetryDelayMs(2, 1000), 2000);
	assert.equal(classifierRetryDelayMs(3, 1000), 4000);
});

test("retry helpers: an HTML error page is judged by its visible text, not by class names or scripts", () => {
	// Shape of a Cloudflare 502 relayed inside a JSON error: the SDK message carries the raw
	// page, and Tailwind classes such as "md:border-gray-400" contain a bare "400" token.
	const page = (body: string, head = "") =>
		`{"error":{"message":"<!DOCTYPE html>\\n<html class=\\"no-js\\"><head><title>wawazz.xyz | 502: Bad gateway</title>${head}</head>` +
		`<body><div class=\\"w-1/3 md:border-b md:border-gray-400 py-8\\"><h1>${body}</h1></div></body></html>","code":502,"status":"Bad Gateway"}}`;
	assert.equal(isNonRetryableClassifierError(page("Error code 502")), false);
	assert.equal(
		isNonRetryableClassifierError(page("Error code 502", '<script>var a=401,b=403;</script><style>.x{z-index:404}</style>')),
		false,
	);
	assert.equal(
		isNonRetryableClassifierError(page("Error code 502", '<script>var a=401;<\\/script>')),
		false,
	);
	// Visible text that really states a deterministic failure still fails closed immediately.
	assert.equal(isNonRetryableClassifierError(page("403 Forbidden")), true);
	assert.equal(isNonRetryableClassifierError(page("Error 404: Not Found")), true);
	// A bare 400 in plain text is unchanged.
	assert.equal(isNonRetryableClassifierError("HTTP 400 Bad Request"), true);
});

test("waitForClassifierRetry resolves false when the signal is already aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	assert.equal(await waitForClassifierRetry(50, controller.signal), false);
	assert.equal(await waitForClassifierRetry(0, undefined), true);
});

/** Swap globalThis.fetch for the duration of one test body. */
async function withGlobalFetch<T>(fake: typeof globalThis.fetch, body: () => Promise<T>): Promise<T> {
	const original = globalThis.fetch;
	globalThis.fetch = fake;
	try {
		return await body();
	} finally {
		globalThis.fetch = original;
	}
}

/** fakeComplete that sends one request through the injected fetch, then reports what the SDK would. */
function fakeCompleteViaFetch(sdkMessage: string) {
	const seenFetch: Array<unknown> = [];
	const fn = async (_model: unknown, _prompt: unknown, options: { fetch?: typeof globalThis.fetch }) => {
		seenFetch.push(options.fetch);
		if (options.fetch) {
			try {
				await options.fetch("https://classifier.test/v1/chat/completions");
			} catch {
				// The SDK swallows the cause and reports only its own message.
			}
		}
		return assistantWith("", "error", sdkMessage);
	};
	return { fn: fn as never, seenFetch };
}

const PROXY_REFUSED = new TypeError("fetch failed", {
	cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7897"), { code: "ECONNREFUSED" }),
});

test("fail-closed reason names the classifier model and the transport cause the SDK dropped", async () => {
	const { fn, seenFetch } = fakeCompleteViaFetch("Connection error.");
	const attempts: ClassifierIoAttempt[] = [];
	const decision = await withGlobalFetch(
		async () => {
			throw PROXY_REFUSED;
		},
		() =>
			classifyInStages(
				fn,
				{ model: { provider: "OpenRouter", id: "deepseek/deepseek-v4.1-flash", api: "openai-completions" } } as never,
				STAGE_PROMPT,
				undefined,
				{ sessionId: "s", retry: { maxAttempts: 2, baseDelayMs: 0 }, onAttempt: (a) => attempts.push(a) },
			),
	);

	assert.equal(decision.decision, "block");
	assert.match(
		decision.reason,
		/^Fast classifier failed; auto mode fails closed: Connection error\. \[classifier OpenRouter\/deepseek\/deepseek-v4\.1-flash; 2 attempts; last: fetch failed ← connect ECONNREFUSED 127\.0\.0\.1:7897 after \d+ ms, no socket assigned; earlier: fetch failed ← connect ECONNREFUSED 127\.0\.0\.1:7897 after \d+ ms, no socket assigned\]$/,
	);
	assert.equal(typeof seenFetch[0], "function");
	assert.match(attempts[0]?.transport ?? "", /ECONNREFUSED 127\.0\.0\.1:7897/);
});

test("APIs that reject a custom fetch get no probe and keep a model-only suffix", async () => {
	const { fn, seenFetch } = fakeCompleteViaFetch("Connection error.");
	const decision = await classifyInStages(
		fn,
		{ model: { provider: "wawazz", id: "gemini", api: "google-generative-ai" } } as never,
		STAGE_PROMPT,
		undefined,
		{ sessionId: "s", retry: { maxAttempts: 1, baseDelayMs: 0 } },
	);

	assert.equal(seenFetch[0], undefined);
	assert.match(decision.reason, /Connection error\. \[classifier wawazz\/gemini; 1 attempt\]$/);
});

test("a timeout while the request is still waiting for headers is reported as such", async () => {
	const fn = async (_model: unknown, _prompt: unknown, options: { fetch?: typeof globalThis.fetch; signal?: AbortSignal }) =>
		options.fetch!("https://classifier.test/v1/chat/completions", { signal: options.signal }) as never;
	const decision = await withGlobalFetch(
		(_input, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
			}),
		() =>
			classifyWithRetry(
				fn as never,
				{ model: { provider: "sssaicode", id: "deepseek-flash", api: "anthropic-messages" } } as never,
				{ systemPrompt: "policy", messages: [] },
				undefined,
				{ timeoutMs: 30, retry: { maxAttempts: 1, baseDelayMs: 0 } },
			),
	);

	assert.equal(decision.decision, "block");
	assert.match(decision.reason, /timed out after 30 ms\. \[classifier sssaicode\/deepseek-flash; 1 attempt; last: (aborted before|no) response headers after \d+ ms, no socket assigned\]$/);
});

test("the probe tells a fresh socket from a reused one that died while pooled", async () => {
	// Keep-alive server that kills the connection when the second request arrives on it:
	// the shape of a pooled socket that is already dead when the next request is written.
	let requestsOnSocket = 0;
	const server = createServer((req, res) => {
		requestsOnSocket += 1;
		if (requestsOnSocket === 2) {
			req.socket.destroy();
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end("{}");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const url = `http://127.0.0.1:${port}/v1/messages`;
	const model = { provider: "sssaicode", id: "deepseek-flash", api: "anthropic-messages" } as never;
	try {
		const first = createTransportProbe(model);
		await (await first.fetch!(url, { method: "POST", body: "{}" })).text();
		assert.match(first.describe() ?? "", /^response headers after \d+ ms, fresh socket 127\.0\.0\.1$/);
		await new Promise((resolve) => setTimeout(resolve, 50)); // let the socket return to the pool

		const second = createTransportProbe(model);
		await assert.rejects(second.fetch!(url, { method: "POST", body: "{}" }));
		assert.match(
			second.describe() ?? "",
			/^fetch failed ← .+ after \d+ ms, reused socket 127\.0\.0\.1 \(request #2, conn \d+\.\ds old, prev request \d+\.\ds ago\)$/,
		);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("describeErrorChain keeps codes, nested causes and Happy Eyeballs entries", () => {
	const connectTimeout = Object.assign(
		new Error("Connect Timeout Error (attempted address: openrouter.ai:443, timeout: 10000ms)"),
		{ code: "UND_ERR_CONNECT_TIMEOUT" },
	);
	assert.equal(
		describeErrorChain(new TypeError("fetch failed", { cause: connectTimeout })),
		"fetch failed ← UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: openrouter.ai:443, timeout: 10000ms)",
	);
	const eyeballs = new AggregateError([
		Object.assign(new Error("connect ETIMEDOUT 104.18.2.115:443"), { code: "ETIMEDOUT" }),
		Object.assign(new Error("connect ENETUNREACH 2606:4700::6812:273:443"), { code: "ENETUNREACH" }),
	]);
	Object.assign(eyeballs, { code: "ETIMEDOUT" });
	assert.equal(
		describeErrorChain(new TypeError("fetch failed", { cause: eyeballs })),
		"fetch failed ← ETIMEDOUT {connect ETIMEDOUT 104.18.2.115:443 | connect ENETUNREACH 2606:4700::6812:273:443}",
	);
	assert.ok(describeErrorChain(new Error("x".repeat(500))).length <= 301);
});
