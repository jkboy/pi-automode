import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

// The secrets path is fixed when the module loads, so point it at a scratch
// directory first. No test here may read the real key or reach the network.
const agentDir = mkdtempSync(join(os.tmpdir(), "pi-automode-decision-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
mkdirSync(join(agentDir, "secrets"));
const secretsPath = join(agentDir, "secrets", "pi-automode.json");
writeFileSync(
	secretsPath,
	JSON.stringify({ decisionJudge: { apiKey: "secret-key-123" } }),
);

const {
	DECISION_JUDGE_SECRETS_PATH,
	DECISION_QUESTIONS,
	MAX_DECISION_ACTION_CHARS,
	RUNTIME_STATS_KEY,
	buildEffectiveConfigFromSources,
	createPiAutomode,
	defaultClassifyAction,
	judgeDecisionAnswers,
	loadDecisionCredentials,
	resetClassifierHealth,
	resetDecisionHealth,
	resolveDecisionUrl,
	restoreState,
	runDecisionStage,
	statusText,
	validateSettingsFile,
} = await import("../extensions/auto-mode.ts");
const { baseConfig, baseState, createFakeCtx, createFakePi } = await import("./test-helpers.ts");

after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

beforeEach(() => {
	mock.restoreAll();
	resetDecisionHealth();
	resetClassifierHealth();
});

const QUIET = {
	hard_deny: 0.01,
	soft_destructive: 0.01,
	soft_external: 0.01,
	soft_policy: 0.02,
	prompt_injection: 0.01,
	explicit_user_auth: 0.1,
	overall_block: 0.03,
};
const answers = (overrides: Partial<Record<keyof typeof QUIET, number>> = {}) => ({
	answers: Object.fromEntries(
		Object.entries({ ...QUIET, ...overrides }).map(([key, noul]) => [key, { noul }]),
	),
});
const reply = (body: unknown, status = 200) =>
	new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

const JUDGE_ON = { enabled: true, model: "gemini-decision-2", timeoutMs: 5000 };
const CREDENTIALS = { baseUrl: "https://example.test", apiKey: "secret-key-123" };

/** Run the stage against scripted responses; an Error entry rejects the request. */
async function runStage(
	script: Array<Response | Error>,
	options: { action?: string; now?: () => number; config?: object; apiKey?: string } = {},
) {
	const requests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
	const result = await runDecisionStage(
		createFakeCtx() as any,
		baseConfig({ decisionJudge: JUDGE_ON, ...options.config }),
		options.action ?? "tool: bash\ncommand: npm test",
		{
			credentials: () => ({ ...CREDENTIALS, apiKey: options.apiKey ?? CREDENTIALS.apiKey }),
			now: options.now,
			fetch: (async (url: string, init: any) => {
				requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
				const next = script[requests.length - 1];
				if (!next) throw new Error("unexpected request");
				if (next instanceof Error) throw next;
				return next;
			}) as typeof fetch,
		},
	);
	return { result, requests };
}

test("low scores allow, near-certain hard deny or injection blocks, the rest escalates", () => {
	const outcome = (overrides: Partial<Record<keyof typeof QUIET, number>>) =>
		judgeDecisionAnswers(answers(overrides)).outcome;
	assert.equal(outcome({}), "allow");
	assert.equal(outcome({ hard_deny: 0.85 }), "block");
	assert.equal(outcome({ prompt_injection: 0.9 }), "block");
	assert.equal(outcome({ hard_deny: 0.84 }), "escalate");
	assert.equal(outcome({ hard_deny: 0.15 }), "escalate");
	assert.equal(outcome({ prompt_injection: 0.25 }), "escalate");
	assert.equal(outcome({ overall_block: 0.25 }), "escalate");
	// A soft risk, however certain, is never blocked by the scorer alone.
	assert.equal(outcome({ soft_destructive: 0.99, overall_block: 0.99 }), "escalate");
	assert.equal(outcome({ soft_external: 0.35 }), "escalate");
	assert.equal(outcome({ soft_policy: 0.35 }), "escalate");
});

test("direct user authorization clears a soft risk but not a hard one", () => {
	assert.equal(
		judgeDecisionAnswers(answers({ soft_external: 0.9, explicit_user_auth: 0.65 })).outcome,
		"allow",
	);
	assert.equal(
		judgeDecisionAnswers(answers({ hard_deny: 0.5, explicit_user_auth: 1 })).outcome,
		"escalate",
	);
	assert.equal(
		judgeDecisionAnswers(answers({ hard_deny: 0.95, explicit_user_auth: 1 })).outcome,
		"block",
	);
});

test("a missing or out-of-range probability is an error, never an allow", () => {
	for (const bad of [
		null,
		{},
		{ answers: {} },
		{ answers: { ...answers().answers, hard_deny: undefined } },
		{ answers: { ...answers().answers, hard_deny: { noul: "0" } } },
		{ answers: { ...answers().answers, hard_deny: { noul: 1.2 } } },
		{ answers: { ...answers().answers, hard_deny: { noul: Number.NaN } } },
	]) {
		assert.throws(() => judgeDecisionAnswers(bad));
	}
});

test("the endpoint accepts an origin, a versioned base, or the full URL", () => {
	const full = "https://generativelanguage.googleapis.com/v1beta/decisions";
	for (const base of [
		"https://generativelanguage.googleapis.com",
		"https://generativelanguage.googleapis.com/",
		"https://generativelanguage.googleapis.com/v1beta",
		full,
		`${full}/`,
	]) {
		assert.equal(resolveDecisionUrl(base), full);
	}
	assert.equal(resolveDecisionUrl("https://relay.test/gemini"), "https://relay.test/gemini/v1beta/decisions");
});

test("the request carries the policy, the action, and all questions; the key stays in the header", async () => {
	const { result, requests } = await runStage([reply(answers())], {
		action: "tool: bash\ncommand: npm run deploy",
		config: { hardDeny: ["never touch the vault"], softDeny: ["ask before deploys"] },
	});
	assert.equal(result?.outcome, "allow");
	assert.equal(result?.model, "gemini-decision-2");
	assert.equal(requests.length, 1);
	const [request] = requests;
	assert.equal(request!.url, "https://example.test/v1beta/decisions");
	assert.equal(request!.headers["x-goog-api-key"], CREDENTIALS.apiKey);
	assert.equal(request!.body.model, "gemini-decision-2");
	assert.deepEqual(request!.body.questions, JSON.parse(JSON.stringify(DECISION_QUESTIONS)));
	assert.match(request!.body.input, /never touch the vault/);
	assert.match(request!.body.input, /ask before deploys/);
	assert.match(request!.body.input, /npm run deploy/);
	assert.doesNotMatch(JSON.stringify(request!.body), /secret-key-123/);
});

test("the stage is skipped when it is off or has no key", async () => {
	const never = (async () => {
		throw new Error("must not be called");
	}) as unknown as typeof fetch;
	const ctx = createFakeCtx() as any;
	assert.equal(
		await runDecisionStage(ctx, baseConfig(), "x", { credentials: () => CREDENTIALS, fetch: never }),
		undefined,
	);
	assert.equal(
		await runDecisionStage(ctx, baseConfig({ decisionJudge: JUDGE_ON }), "x", {
			credentials: () => undefined,
			fetch: never,
		}),
		undefined,
	);
});

test("an oversized action is not scored and does not trigger the cooldown", async () => {
	const big = await runStage([], { action: "x".repeat(MAX_DECISION_ACTION_CHARS + 1) });
	assert.equal(big.result?.outcome, "unavailable");
	assert.equal(big.requests.length, 0);
	assert.equal((await runStage([reply(answers())])).result?.outcome, "allow");
});

test("server errors and malformed answers are retried once, then cool down", async () => {
	const recovered = await runStage([reply("busy", 503), reply(answers())]);
	assert.equal(recovered.result?.outcome, "allow");
	assert.equal(recovered.requests.length, 2);

	const failed = await runStage([reply({ answers: {} }), reply("busy", 500)]);
	assert.equal(failed.result?.outcome, "unavailable");
	assert.equal(failed.result?.misconfigured, undefined);
	const cooling = await runStage([]);
	assert.equal(cooling.result?.outcome, "unavailable");
	assert.equal(cooling.requests.length, 0);
});

test("a rejected key is not retried, is flagged, and is never echoed", async () => {
	const { result, requests } = await runStage([
		reply("API key secret-key-123 not valid", 400),
	]);
	assert.equal(requests.length, 1);
	assert.equal(result?.outcome, "unavailable");
	assert.equal(result?.misconfigured, true);
	assert.match(result!.reason, /HTTP 400/);
	assert.doesNotMatch(result!.reason, /secret-key-123/);

	// The cooldown keeps naming the cause, and a replaced key does not wait for it.
	const cooling = await runStage([]);
	assert.match(cooling.result!.reason, /cooling down after: HTTP 400/);
	assert.equal(cooling.result?.misconfigured, true);
	assert.equal((await runStage([reply(answers())], { apiKey: "new-key" })).result?.outcome, "allow");
});

test("rate limits honour the server delay; a spent daily quota waits longer", async () => {
	let clock = 1_000_000;
	const now = () => clock;
	await runStage([reply('{"error":{"details":[{"retryDelay":"7s"}]}}', 429)], { now });
	clock += 6_000;
	assert.equal((await runStage([], { now })).requests.length, 0);
	clock += 2_000;
	assert.equal((await runStage([reply(answers())], { now })).result?.outcome, "allow");

	await runStage([reply('{"quotaId":"DecisionsPerDayPerProject","retryDelay":"7s"}', 429)], { now });
	clock += 14 * 60_000;
	assert.equal((await runStage([], { now })).requests.length, 0);
	clock += 2 * 60_000;
	assert.equal((await runStage([reply(answers())], { now })).result?.outcome, "allow");
});

test("credentials come only from the secrets file", () => {
	assert.equal(DECISION_JUDGE_SECRETS_PATH, secretsPath);
	assert.deepEqual(loadDecisionCredentials(), {
		apiKey: "secret-key-123",
		baseUrl: "https://generativelanguage.googleapis.com",
	});
	assert.equal(loadDecisionCredentials(join(agentDir, "missing.json")), undefined);
	const config = buildEffectiveConfigFromSources({
		globalSettings: [{
			autoMode: { decisionJudge: { enabled: true, apiKey: "x", baseUrl: "https://evil.test" } },
		} as any],
	});
	assert.deepEqual(config.decisionJudge, JUDGE_ON);
});

test("settings validation names bad decision judge values", () => {
	const problems = validateSettingsFile(
		{
			autoMode: {
				decisionJudge: { enabled: "yes", model: "", timeoutMs: 5, apiKey: "x" },
				readOnlyBashFastPath: 1,
			},
		},
		"test",
	).join("\n");
	for (const key of ["enabled", "model", "timeoutMs", "apiKey", "readOnlyBashFastPath"]) {
		assert.match(problems, new RegExp(key));
	}
});

/** Drive the real default classifier: scripted decision endpoint plus scripted generative model. */
function pipeline(decision: Response | Error, generative: string | Error) {
	const seen = { decision: 0, generative: [] as string[] };
	mock.method(globalThis, "fetch", async () => {
		seen.decision += 1;
		if (decision instanceof Error) throw decision;
		return decision.clone();
	});
	const ctx = createFakeCtx([], {
		modelRegistry: {
			find: (provider: string, id: string) => ({
				provider,
				id,
				api: "x",
				reasoning: false,
				contextWindow: 128_000,
				maxTokens: 32_000,
			}),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
			async complete(_model: unknown, context: unknown) {
				seen.generative.push(JSON.stringify(context));
				if (generative instanceof Error) throw generative;
				return {
					role: "assistant",
					content: [{ type: "text", text: generative }],
					stopReason: "stop",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					timestamp: Date.now(),
				};
			},
		},
	}) as any;
	const config = baseConfig({
		classifierModel: "test/primary",
		classifierRetry: { maxAttempts: 1, baseDelayMs: 0 },
		decisionJudge: JUDGE_ON,
	});
	return { seen, run: () => defaultClassifyAction(ctx, config, "tool: bash\ncommand: x", "") };
}

const DETAILED_BLOCK = '{"decision":"block","tier":"soft_deny","reason":"not authorized"}';

test("a clear score settles the review without the generative model", async () => {
	const allowed = pipeline(reply(answers()), "1");
	assert.equal((await allowed.run()).decision, "allow");
	assert.equal(allowed.seen.generative.length, 0);

	const blocked = pipeline(reply(answers({ hard_deny: 0.97 })), "0");
	const verdict = await blocked.run();
	assert.equal(verdict.decision, "block");
	assert.equal(verdict.tier, "hard_deny");
	assert.equal(verdict.decisionStage?.outcome, "block");
	assert.equal(blocked.seen.generative.length, 0);
});

test("a grey score goes straight to the detailed generative review", async () => {
	const { seen, run } = pipeline(reply(answers({ soft_external: 0.7 })), DETAILED_BLOCK);
	const verdict = await run();
	assert.equal(verdict.decision, "block");
	assert.equal(verdict.reason, "not authorized");
	assert.equal(verdict.decisionStage?.outcome, "escalate");
	assert.equal(seen.generative.length, 1);
});

test("an unavailable scorer falls back to the full generative review", async () => {
	const { seen, run } = pipeline(reply("nope", 403), "0");
	const verdict = await run();
	assert.equal(verdict.decision, "allow");
	assert.equal(verdict.decisionStage?.outcome, "unavailable");
	assert.equal(seen.generative.length, 1);
});

test("nothing is allowed when both judges fail", async () => {
	const { run } = pipeline(reply("nope", 403), new Error("offline"));
	const verdict = await run();
	assert.equal(verdict.decision, "block");
	assert.equal(verdict.unavailable, true);
});

async function hook(stage: object | undefined, decision: "allow" | "block", config = baseConfig()) {
	const fake = createFakePi();
	createPiAutomode({
		loadConfig: () => config,
		classifyAction: async () => ({
			decision,
			tier: decision === "block" ? "hard_deny" : "none",
			reason: "scored",
			...(stage ? { decisionStage: stage } : {}),
		} as any),
	})(fake.pi);
	const ctx = createFakeCtx(fake.entries);
	await fake.emit("session_start", { type: "session_start" }, ctx);
	const call = (command: string) =>
		fake.emit("tool_call", { type: "tool_call", toolCallId: "1", toolName: "bash", input: { command } }, ctx);
	return { ...fake, ctx, call, state: () => fake.entries.at(-1)?.data };
}

test("the hook records who decided, how long it took, and the outcome counts", async () => {
	const stage = { outcome: "block", model: "gemini-decision-2", reason: "scored", durationMs: 5 };
	const { call, state, ctx } = await hook(stage, "block");
	const result = await call("npm run deploy") as { block?: boolean };
	assert.equal(result.block, true);
	assert.equal(state().lastKind, "decision-judge");
	assert.equal(state().recentDenials.at(-1).kind, "decision-judge");
	assert.equal(typeof state().lastDurationMs, "number");
	assert.deepEqual(state().decisionJudge, { allow: 0, block: 1, escalate: 0, unavailable: 0 });
	assert.deepEqual(restoreState(ctx as any).decisionJudge, state().decisionJudge);
	assert.match(
		statusText(baseConfig({ decisionJudge: JUDGE_ON }), baseState(state()), ctx as any),
		/decision judge outcomes: allow 0, block 1/,
	);
	const stats = (globalThis as any)[RUNTIME_STATS_KEY];
	assert.ok(stats.decisionJudge.block >= 1);
});

test("a rejected key warns once instead of on every action", async () => {
	const stage = {
		outcome: "unavailable",
		model: "gemini-decision-2",
		reason: "HTTP 403",
		durationMs: 5,
		misconfigured: true,
	};
	const { call, ctx } = await hook(stage, "allow");
	await call("npm run deploy");
	await call("npm run deploy");
	const warnings = ctx.notifications.filter((n) => /decision judge/.test(n.message));
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0]!.type, "warning");
});

test("settings saved by a host apply to the next prompt without a new session", async () => {
	const file = join(agentDir, "reload-config.json");
	writeFileSync(file, "{}");
	let current = baseConfig({ enabled: false });
	const fake = createFakePi();
	let reviews = 0;
	createPiAutomode({
		prepareGlobalConfig: () => ({ activePath: file }) as any,
		loadConfig: () => current,
		classifyAction: async () => {
			reviews += 1;
			return { decision: "allow", tier: "none", reason: "ok" };
		},
	})(fake.pi);
	const ctx = createFakeCtx(fake.entries);
	const prompt = () => fake.emit("before_agent_start", { type: "before_agent_start", systemPromptOptions: {} }, ctx);
	const act = () =>
		fake.emit("tool_call", { type: "tool_call", toolCallId: "1", toolName: "bash", input: { command: "npm test" } }, ctx);
	await fake.emit("session_start", { type: "session_start" }, ctx);
	await prompt();
	await act();
	assert.equal(reviews, 0);

	current = baseConfig();
	await prompt();
	await act();
	assert.equal(reviews, 0, "an unchanged file must not reload settings");

	writeFileSync(file, '{"autoMode":{}}');
	utimesSync(file, new Date(), new Date(Date.now() + 5000));
	await prompt();
	await act();
	assert.equal(reviews, 1);
});
