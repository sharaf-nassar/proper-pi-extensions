import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const originalHome = process.env.HOME;
const testHome = mkdtempSync(join(tmpdir(), "proper-llm-router-judge-test-"));
process.env.HOME = testHome;
delete process.env.PI_CODING_AGENT_DIR; // keep models.json migration in the temp home
const {
	default: llmRouter,
	loadConfig,
	saveConfig,
} = await import("../llm-router.ts");
after(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	rmSync(testHome, { recursive: true, force: true });
});

const models = [
	"claude-haiku-5-5",
	"claude-sonnet-5-5",
	"claude-opus-5-5",
	"claude-fable-5-1",
	"gpt-6-luna",
	"gpt-6.1-sol",
	"gpt-6-astra",
].map((id) => ({
	provider: "cliproxyapi",
	id,
	api: "cliproxyapi-codex-responses",
}));

function inputHandler(extra: Record<string, unknown> = {}) {
	let handler:
		| ((event: any, ctx: any) => Promise<{ action: string }>)
		| undefined;
	llmRouter({
		on(name: string, candidate: typeof handler) {
			if (name === "input") handler = candidate;
		},
		registerVirtualModel() {},
		registerCommand() {},
		async setModel() {
			return true;
		},
		...extra,
	} as unknown as Parameters<typeof llmRouter>[0]);
	assert.ok(handler);
	return handler;
}

// @lat: [[lat.md/proper-llm-router/tests#Verification#Command pin fixtures]]
test("defaults pin refine to the high-judgment arm", () => {
	const defaults = loadConfig("/__proper-llm-router-missing-config__.json");
	assert.deepEqual(defaults.commandPins.refine, {
		model: "claude-fable-5-1",
		effort: "xhigh",
	});
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Judge fast fixture]]
test("CPA judge uses Pi registry auth and forwards fast mode", async () => {
	const defaults = loadConfig("/__proper-llm-router-missing-config__.json");
	assert.equal(defaults.judge.fast, false);
	mkdirSync(join(testHome, ".pi", "agent"), { recursive: true });
	const handler = inputHandler();
	const captured: Array<{ model: any; options: Record<string, unknown> }> = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		throw new Error(`unexpected raw network request: ${input}`);
	};

	// both CPA- and OpenAI-flavoured Codex Responses ids must take the
	// "required" toolChoice branch, so the judge entry's api varies per run
	const judgeEntry = models.find((model) => model.id === "gpt-6.1-sol");
	assert.ok(judgeEntry);
	const run = async (
		fast: boolean,
		api = "cliproxyapi-codex-responses",
		model = defaults.judge.model,
	) => {
		judgeEntry.api = api;
		saveConfig({
			...defaults,
			judge: { ...defaults.judge, fast, model },
		});
		await handler(
			{ text: "implement a specified parser", images: [] },
			{
				model: { provider: "llm-router", id: "auto" },
				modelRegistry: {
					getAvailable: () => models,
					find: (provider: string, id: string) =>
						models.find(
							(model) => model.provider === provider && model.id === id,
						),
					async complete(model: any, _context: unknown, options: any) {
						captured.push({ model, options });
						return {
							content: [
								{
									type: "toolCall",
									name: "route_model",
									arguments: {
										model: "gpt-6-1-sol",
										rationale: "fixture",
									},
								},
							],
						};
					},
				},
				ui: { notify() {}, onTerminalInput: undefined },
			},
		);
	};

	try {
		await run(true);
		await run(false);
		await run(false, "openai-codex-responses");
		await run(false, "cliproxyapi-codex-responses", "claude-opus-5-5");
	} finally {
		globalThis.fetch = originalFetch;
	}

	assert.equal(captured.length, 4);
	assert.equal(captured[0]?.model.provider, "cliproxyapi");
	assert.equal(captured[0]?.model.id, "gpt-6.1-sol");
	assert.equal(captured[0]?.options.serviceTier, "priority");
	assert.equal(captured[0]?.options.toolChoice, "required");
	assert.equal("serviceTier" in (captured[1]?.options ?? {}), false);
	assert.equal(captured[1]?.options.toolChoice, "required");
	assert.equal(captured[2]?.options.toolChoice, "required");
	// CPA's provider implements only streamSimple, which reads `reasoning`
	assert.equal(captured[1]?.options.reasoningEffort, "medium");
	assert.equal(captured[1]?.options.reasoning, "medium");
	// Claude 5.1+ rejects forced tools, and CPA passes the 400 through
	assert.equal(captured[3]?.model.id, "claude-opus-5-5");
	assert.equal(captured[3]?.options.toolChoice, "auto");
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Judge usage fixture]]
test("judge spend is recorded as session usage", async () => {
	mkdirSync(join(testHome, ".pi", "agent"), { recursive: true });
	saveConfig(loadConfig("/__proper-llm-router-missing-config__.json"));
	const records: unknown[] = [];
	const handler = inputHandler({
		appendUsage: (record: unknown) => records.push(record),
	});
	const usage = { totalTokens: 7 };
	await handler(
		{ text: "implement a specified parser", images: [] },
		{
			model: { provider: "llm-router", id: "auto" },
			modelRegistry: {
				getAvailable: () => models,
				find: (provider: string, id: string) =>
					models.find(
						(model) => model.provider === provider && model.id === id,
					),
				async complete() {
					return {
						content: [
							{
								type: "toolCall",
								name: "route_model",
								arguments: { model: "gpt-6-1-sol", rationale: "fixture" },
							},
						],
						usage,
					};
				},
			},
			ui: { notify() {}, onTerminalInput: undefined },
		},
	);
	assert.deepEqual(records, [
		{
			kind: "llm-router-judge",
			provider: "cliproxyapi",
			model: "gpt-6.1-sol",
			usage,
		},
	]);
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Judge failure fixture]]
test("judge failures preserve usage, retry only transient errors and never expose provider bodies", async () => {
	mkdirSync(join(testHome, ".pi", "agent"), { recursive: true });
	const config = loadConfig("/__proper-llm-router-missing-config__.json");
	saveConfig(config);
	const verdict = {
		content: [
			{
				type: "toolCall",
				name: "route_model",
				arguments: { model: "gpt-6-astra", rationale: "fixture" },
			},
		],
	};
	for (const [message, status, retry, expected] of [
		[
			"401 Expired credential. Please sign in again.",
			undefined,
			false,
			/401.*sign in again/i,
		],
		["Provider returned error", 401, false, /401.*sign in again/i],
		["Forbidden", 403, false, /403.*access/i],
		["429 insufficient_quota", 429, false, /429.*quota/i],
		["503 Service unavailable", 503, true, /gpt-6-astra/],
		["", undefined, true, /gpt-6-astra/],
		["thrown", 401, false, /401.*sign in again/i],
	] as const) {
		const notices: string[] = [];
		const records: unknown[] = [];
		const switched: string[] = [];
		const handler = inputHandler({
			appendUsage: (record: unknown) => records.push(record),
			async setModel(model: { id: string }) {
				switched.push(model.id);
				return true;
			},
		});
		let attempts = 0;
		await handler(
			{ text: "implement a specified parser", images: [] },
			{
				model: { provider: "llm-router", id: "auto" },
				modelRegistry: {
					getAvailable: () => models,
					find: (_provider: string, id: string) =>
						models.find((m) => m.id === id),
					async complete(_model: unknown, _context: unknown, options: any) {
						if (++attempts > 1) return verdict;
						if (!message) return { content: [] };
						if (message === "thrown")
							throw Object.assign(new Error("private-token"), { status });
						if (status) options.onResponse?.({ status });
						return {
							...verdict,
							stopReason: "error",
							errorMessage: `${message}\nAuthorization: Bearer private-token\x1b[31m`,
						};
					},
				},
				ui: { notify: (text: string) => notices.push(text) },
			},
		);
		assert.equal(attempts, retry ? 2 : 1, message);
		assert.equal(records.length, message === "thrown" ? 0 : attempts);
		assert.deepEqual(switched, [retry ? "gpt-6-astra" : config.fallbackModel]);
		assert.match(notices.at(-1) ?? "", expected);
		assert.doesNotMatch(notices.join(""), /private-token|Authorization/);
		assert.ok(!notices.join("").includes("\x1b[31m"));
	}
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Legacy auth config migration]]
test("obsolete router auth fields are ignored", () => {
	const configPath = join(testHome, "legacy.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			judge: {
				baseUrl: "http://cpa.test/v1",
				apiKeyEnv: "OLD_KEY",
				model: "gpt-5.6-terra",
			},
			cpaKeyEnv: "OLD_KEY",
		}),
	);
	const config = loadConfig(configPath);
	assert.equal("baseUrl" in config.judge, false);
	assert.equal("apiKeyEnv" in config.judge, false);
	assert.equal("cpaKeyEnv" in config, false);
});
