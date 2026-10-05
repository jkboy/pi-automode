import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	buildEffectiveConfigFromSources,
	defaultClassifyAction,
	resetClassifierHealth,
	restoreState,
	statusLine,
	statusText,
	validateSettingsFile,
} from "../extensions/auto-mode.ts";
import { baseConfig, baseState, createFakeCtx, setupHookTest } from "./test-helpers.ts";

const ALLOW = '{"decision":"allow","tier":"allow","reason":"fine"}';
const BLOCK = '{"decision":"block","tier":"soft_deny","reason":"nope"}';

function assistantWith(text: string, stopReason = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "test",
		provider: "test",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason,
		timestamp: Date.now(),
	} as AssistantMessage;
}

type Script = (call: number) => AssistantMessage | Error;

/** Registry whose models answer from per-model scripts; absent scripts mean "model not registered". */
function fakeRegistry(scripts: Record<string, Script>) {
	const calls: Record<string, number> = {};
	const registry = {
		find(provider: string, id: string) {
			return `${provider}/${id}` in scripts
				? { provider, id, api: "x", reasoning: false, contextWindow: 128_000, maxTokens: 32_000 }
				: undefined;
		},
		async getApiKeyAndHeaders() {
			return { ok: true, apiKey: "k" };
		},
		async complete(model: { provider: string; id: string }) {
			const key = `${model.provider}/${model.id}`;
			calls[key] = (calls[key] ?? 0) + 1;
			const out = scripts[key]!(calls[key]!);
			if (out instanceof Error) throw out;
			return out;
		},
	};
	return { registry, calls };
}

const CONFIG = baseConfig({
	classifierModel: "test/primary",
	classifierFallbackModels: ["test/fallback"],
	classifierRetry: { maxAttempts: 2, baseDelayMs: 0 },
});
const ACTION = '{"toolName":"bash","input":{"command":"curl example.com"}}';

async function classify(
	scripts: Record<string, Script>,
	config = CONFIG,
	ctxOverrides: Record<string, unknown> = {},
) {
	const { registry, calls } = fakeRegistry(scripts);
	const ctx = createFakeCtx([], { modelRegistry: registry, ...ctxOverrides });
	const result = await defaultClassifyAction(ctx as never, config, ACTION, "");
	return { result, calls };
}

const down: Script = () => new Error("503 upstream connect error");
const allow: Script = () => assistantWith("0");

beforeEach(() => resetClassifierHealth());

test("primary exhausting its transient retries falls over to the fallback model", async () => {
	const { result, calls } = await classify({ "test/primary": down, "test/fallback": allow });

	assert.equal(result.decision, "allow");
	assert.equal(result.unavailable, undefined);
	assert.deepEqual(calls, { "test/primary": 2, "test/fallback": 1 });
	assert.equal(result.failover?.length, 1);
	assert.equal(result.failover?.[0]?.model, "test/primary");
	assert.match(result.failover?.[0]?.reason ?? "", /503/);
	assert.equal(result.io?.model, "test/fallback");
	assert.deepEqual(
		result.io?.attempts.map((a) => a.model),
		["test/primary", "test/primary", "test/fallback"],
	);
});

test("a clean block verdict from the primary is final; the fallback is never consulted", async () => {
	const { result, calls } = await classify({
		"test/primary": (n) => assistantWith(n === 1 ? "1" : BLOCK),
		"test/fallback": allow,
	});

	assert.equal(result.decision, "block");
	assert.equal(result.tier, "soft_deny");
	assert.equal(result.unavailable, undefined);
	assert.equal(result.failover, undefined);
	assert.equal(calls["test/fallback"], undefined);
});

test("a non-retryable error on the primary skips straight to the fallback", async () => {
	const { result, calls } = await classify({
		"test/primary": () => new Error("401 Unauthorized"),
		"test/fallback": allow,
	});

	assert.equal(result.decision, "allow");
	assert.deepEqual(calls, { "test/primary": 1, "test/fallback": 1 });
});

test("malformed output after the parse budget falls over to the fallback", async () => {
	const { result, calls } = await classify({
		"test/primary": () => assistantWith("maybe"),
		"test/fallback": allow,
	});

	assert.equal(result.decision, "allow");
	assert.deepEqual(calls, { "test/primary": 2, "test/fallback": 1 });
});

test("an unregistered primary model falls over to the fallback", async () => {
	const { result, calls } = await classify({ "test/fallback": allow });

	assert.equal(result.decision, "allow");
	assert.deepEqual(calls, { "test/fallback": 1 });
	assert.match(result.failover?.[0]?.reason ?? "", /No classifier model\/API key available/);
});

test("every model unavailable blocks fail-closed and names each model", async () => {
	const { result } = await classify({ "test/primary": down, "test/fallback": down });

	assert.equal(result.decision, "block");
	assert.equal(result.unavailable, true);
	assert.equal(result.failover?.length, 2);
	assert.match(result.reason, /All 2 classifier models failed; auto mode fails closed/);
	assert.match(result.reason, /\[test\/primary\]/);
	assert.match(result.reason, /\[test\/fallback\]/);
});

test("with no fallback configured the single-model behavior is unchanged", async () => {
	const { result } = await classify(
		{ "test/primary": down },
		baseConfig({ classifierModel: "test/primary", classifierRetry: { maxAttempts: 2, baseDelayMs: 0 } }),
	);

	assert.equal(result.decision, "block");
	assert.equal(result.unavailable, true);
	assert.equal("failover" in result, false);
	assert.match(result.reason, /^Fast classifier failed; auto mode fails closed: 503/);
	assert.equal(result.io?.attempts.every((a) => a.model === undefined), true);
});

test("a fallback listing the primary again does not retry the same model", async () => {
	const { calls } = await classify(
		{ "test/primary": down },
		baseConfig({
			classifierModel: "test/primary",
			classifierFallbackModels: ["test/primary"],
			classifierRetry: { maxAttempts: 2, baseDelayMs: 0 },
		}),
	);

	assert.deepEqual(calls, { "test/primary": 2 });
});

test("an unavailable model is tried last until its cooldown lapses", async () => {
	mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
	try {
		let primaryDown = true;
		const scripts: Record<string, Script> = {
			"test/primary": () => (primaryDown ? new Error("503 down") : assistantWith("0")),
			"test/fallback": allow,
		};
		const first = await classify(scripts);
		assert.deepEqual(first.calls, { "test/primary": 2, "test/fallback": 1 });

		const second = await classify(scripts);
		assert.deepEqual(second.calls, { "test/fallback": 1 }, "primary is skipped while cooling");
		assert.equal(second.result.failover, undefined, "fallback answering first is not a failover");

		mock.timers.tick(61_000);
		primaryDown = false;
		const third = await classify(scripts);
		assert.deepEqual(third.calls, { "test/primary": 1 }, "recovered primary is first again");
	} finally {
		mock.timers.reset();
	}
});

test("an aborted run does not fall over to the fallback or poison the primary", async () => {
	const controller = new AbortController();
	controller.abort();
	const { result, calls } = await classify(
		{ "test/primary": down, "test/fallback": allow },
		CONFIG,
		{ signal: controller.signal },
	);
	assert.equal(result.unavailable, true);
	assert.equal(calls["test/fallback"], undefined);

	const next = await classify({ "test/primary": allow, "test/fallback": down });
	assert.deepEqual(next.calls, { "test/primary": 1 }, "abort did not start a cooldown");
});

test("classifierFallbackModels validates entries and later scopes replace earlier ones", () => {
	assert.deepEqual(
		validateSettingsFile({ autoMode: { classifierFallbackModels: ["a/b", "c/d/e"] } }, "inline"),
		[],
	);
	for (const bad of ["a/b", ["nope"], [1], ["a/"]]) {
		assert.match(
			validateSettingsFile({ autoMode: { classifierFallbackModels: bad as never } }, "inline").join("\n"),
			/classifierFallbackModels must be an array of provider\/model strings/,
		);
	}

	assert.deepEqual(buildEffectiveConfigFromSources({}).classifierFallbackModels, []);
	const merged = buildEffectiveConfigFromSources({
		globalSettings: [{ autoMode: { classifierFallbackModels: ["a/one"] } }],
		projectLocalSettings: [{ autoMode: { classifierFallbackModels: ["b/two", "c/three"] } }],
	});
	assert.deepEqual(merged.classifierFallbackModels, ["b/two", "c/three"]);
	const invalidIgnored = buildEffectiveConfigFromSources({
		globalSettings: [{ autoMode: { classifierFallbackModels: ["a/one"] } }],
		projectLocalSettings: [{ autoMode: { classifierFallbackModels: ["bad"] } }],
	});
	assert.deepEqual(invalidIgnored.classifierFallbackModels, ["a/one"]);
});

test("failover and unavailable counters persist, restore, and reach the status surfaces", async () => {
	const verdicts = [
		{ decision: "allow", tier: "allow", reason: "ok", failover: [{ model: "test/primary", reason: "down" }] },
		{ decision: "block", tier: "none", reason: "all failed", unavailable: true, failover: [] },
		{ decision: "allow", tier: "allow", reason: "ok" },
	] as const;
	let i = 0;
	const t = await setupHookTest({ classifier: async () => verdicts[i++] as never });
	for (let n = 0; n < 3; n += 1) {
		await t.emit("tool_call", { toolName: "bash", input: { command: `curl example.com/${n}` } }, t.ctx);
	}

	const last = t.entries.filter((e) => e.customType === "pi-automode-state").at(-1)!.data;
	assert.equal(last.classifierFailovers, 1);
	assert.equal(last.classifierUnavailable, 1);

	const restored = restoreState({ sessionManager: { getEntries: () => t.entries } } as never);
	assert.equal(restored.classifierFailovers, 1);
	assert.equal(restored.classifierUnavailable, 1);
	const legacy = restoreState({
		sessionManager: {
			getEntries: () => [{ type: "custom", customType: "pi-automode-state", data: { checkedActions: 4 } }],
		},
	} as never);
	assert.equal(legacy.classifierFailovers, 0);

	assert.equal(statusLine(baseConfig(), baseState({ classifierFailovers: 2, classifierUnavailable: 1 })), "AM● a:0 d:0 fo:2 un:1");
	assert.match(statusText(baseConfig({ classifierFallbackModels: ["a/b", "c/d"] }), baseState({ classifierFailovers: 2 })), /classifier fallbacks: a\/b, c\/d[\s\S]*classifier failovers: 2/);
});
