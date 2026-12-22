import assert from "node:assert/strict";
import { test } from "node:test";
import { type Context, normalizeContext } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as streamBedrock } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { stream as streamGoogle } from "@earendil-works/pi-ai/api/google-generative-ai";
import { stream as streamGoogleInteractions } from "@earendil-works/pi-ai/api/google-interactions";
import { stream as streamVertex } from "@earendil-works/pi-ai/api/google-vertex";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { GOOGLE_AI_ULTRA_MODELS } from "@earendil-works/pi-ai/providers/google-ai-ultra.models";
import { GOOGLE_VERTEX_MODELS } from "@earendil-works/pi-ai/providers/google-vertex.models";
import {
	completionOptions,
	DEFAULTS,
	type Effort,
	pacifyText,
} from "../pacify.ts";

// Exercise the rewrite caller as well as the raw serializer, including stored effort normalization.
async function rewritePayload(
	model: Parameters<typeof completionOptions>[0],
	effort: Effort | null,
	serialize:
		| typeof stream
		| typeof streamGoogle
		| typeof streamVertex
		| typeof streamGoogleInteractions,
) {
	let payload: any;
	let requests = 0;
	const ctx: any = {
		scopedModels: [],
		model,
		modelRegistry: {
			getAvailable: () => [model],
			async complete(selected: any, context: Context, options: any) {
				requests++;
				const response = await serialize(selected, normalizeContext(context), {
					...options,
					apiKey: "offline-test",
					headers: { authorization: "Bearer offline-test" },
					fetch() {
						throw new Error("unexpected provider network request");
					},
					onPayload(value) {
						payload = value;
						throw new Error("payload captured before networking");
					},
				}).result();
				assert.match(response.errorMessage ?? "", /payload captured/);
				return {
					stopReason: "stop",
					content: [
						{ type: "text", text: "<rewrite>fix the parser now</rewrite>" },
					],
				};
			},
		},
	};
	await pacifyText(
		ctx,
		{ ...DEFAULTS, model: `${model.provider}/${model.id}`, effort },
		"fix the stupid parser now",
		new AbortController().signal,
	);
	assert.equal(requests, 1);
	return payload;
}

// @lat: [[proper-pacify/tests#Verification#Provider payload fixture]]
test("raw Anthropic payloads carry adaptive effort, budgeted thinking and explicit off", async () => {
	for (const variant of ["adaptive", "budget", "managed", "off"] as const) {
		const model: any = {
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			api: "anthropic-messages",
			reasoning: true,
			maxTokens: 16384,
			contextWindow: 200000,
			baseUrl: "https://unused.invalid",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compat:
				variant === "budget"
					? {}
					: {
							forceAdaptiveThinking: true,
							supportsMidConvoEffort: variant === "managed",
						},
		};
		const payload = await rewritePayload(
			model,
			variant === "off" ? null : "medium",
			stream,
		);
		assert.match(JSON.stringify(payload.system), /you have no tools/);
		assert.match(JSON.stringify(payload.messages), /Change tone only/);
		if (variant === "budget") {
			assert.equal(payload.thinking.type, "enabled");
			assert.equal(payload.thinking.budget_tokens, 8192);
			assert.ok(payload.max_tokens >= payload.thinking.budget_tokens + 1024);
		} else if (variant === "off") {
			assert.equal(payload.thinking.type, "disabled");
		} else {
			assert.equal(payload.thinking.type, "adaptive");
			// Pi 1.5.0 pins managed-effort models to a cap-safe top-level "low";
			// the requested level travels in the effort marker messages.
			assert.equal(
				payload.output_config.effort,
				variant === "managed" ? "low" : "medium",
			);
			if (variant === "managed")
				assert.match(JSON.stringify(payload.messages), /medium/);
		}
	}
});

test("Claude 5.6 raw payloads use adaptive thinking with per-message effort", async () => {
	for (const [id, effort] of [
		["claude-opus-5-6", "max"],
		["claude-sonnet-5-6", "xhigh"],
	] as const) {
		const payload = await rewritePayload(ANTHROPIC_MODELS[id], effort, stream);
		assert.equal(payload.thinking.type, "adaptive");
		assert.equal(payload.output_config.effort, "low");
		assert.deepEqual(payload.messages.at(-1), {
			role: "system",
			content: [],
			output_config: { effort },
		});
	}
});

test("budgeted thinking leaves answer room below the model ceiling", () => {
	const model: any = {
		api: "anthropic-messages",
		reasoning: true,
		maxTokens: 8192,
		contextWindow: 200000,
	};
	const options = completionOptions(
		model,
		DEFAULTS,
		new AbortController().signal,
		{ messages: [] },
		40,
	);
	assert.equal(options.maxTokens, 8192);
	assert.equal(
		"thinkingBudgetTokens" in options && options.thinkingBudgetTokens,
		7168,
	);
	assert.throws(
		() =>
			completionOptions(
				{ ...model, maxTokens: 1024 },
				DEFAULTS,
				new AbortController().signal,
				{ messages: [] },
				40,
			),
		/not enough token capacity/,
	);
});

test("raw Google payloads without format metadata retain legacy levels and budgets", async () => {
	for (const [id, expected, effort = DEFAULTS.effort] of [
		["gemini-3.1-pro-preview", { thinkingLevel: "HIGH" }],
		["gemini-3-flash-preview", { thinkingLevel: "MEDIUM" }],
		["gemini-2.5-pro", { thinkingBudget: 8192 }],
		["gemini-live-4-custom", { thinkingLevel: "MEDIUM" }],
		["gemini-4-hydrogen", { thinkingLevel: "XHIGH" }, "xhigh"],
		// Unsupported levels clamp to the nearest one the model has.
		["gemini-4-hydrogen", { thinkingLevel: "XHIGH" }, "max"],
		["gemini-3-flash-preview", { thinkingLevel: "HIGH" }, "max"],
		// Budgets stop at high, as in Pi's own mapping.
		["gemini-2.5-pro", { thinkingBudget: 32768 }, "xhigh"],
	] as const) {
		const model: any = {
			provider: "google",
			id,
			api: "google-generative-ai",
			reasoning: true,
			...(id === "gemini-4-hydrogen"
				? { thinkingLevelMap: { xhigh: "xhigh", max: null } }
				: {}),
			maxTokens: 65536,
			contextWindow: 200000,
			baseUrl: "https://unused.invalid",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const context = {
			messages: [
				{ role: "user" as const, content: "fix the parser", timestamp: 0 },
			],
		};
		const options = completionOptions(
			model,
			{ ...DEFAULTS, effort },
			new AbortController().signal,
			context,
			40,
		);
		let payload: any;
		const response = await streamGoogle(model, normalizeContext(context), {
			...options,
			apiKey: "offline-test",
			onPayload(value) {
				payload = value;
				throw new Error("payload captured before networking");
			},
		}).result();
		assert.match(response.errorMessage ?? "", /payload captured/);
		assert.deepEqual(payload.config.thinkingConfig, {
			includeThoughts: true,
			...expected,
		});
		assert.ok(payload.config.maxOutputTokens >= 9216);
	}
});

test("Pi 1.11 Google and Vertex payloads honor the model's thinking format before its ID", async () => {
	const pro = GOOGLE_VERTEX_MODELS["gemini-3.1-pro-preview"];
	for (const [model, effort, expected] of [
		[GOOGLE_MODELS["gemini-helium"], "max", { thinkingLevel: "XHIGH" }],
		[GOOGLE_MODELS["gemini-pro-latest"], "medium", { thinkingLevel: "MEDIUM" }],
		[pro, "medium", { thinkingLevel: "MEDIUM" }],
		[
			{ ...pro, id: "custom-alias", thinkingLevelMap: { medium: "LoW" } },
			"medium",
			{ thinkingLevel: "LOW" },
		],
		[
			{ ...pro, compat: { thinkingConfig: "budget" } },
			"medium",
			{ thinkingBudget: -1 },
		],
		[
			{ ...pro, id: "custom-2.5", compat: { thinkingConfig: "budget" } },
			"medium",
			{ thinkingBudget: -1 },
		],
		[GOOGLE_MODELS["gemini-2.5-pro"], "high", { thinkingBudget: 32768 }],
	] as const) {
		const payload = await rewritePayload(
			model,
			effort,
			model.api === "google-vertex" ? streamVertex : streamGoogle,
		);
		assert.deepEqual(
			payload.config.thinkingConfig,
			{ includeThoughts: true, ...expected },
			model.id,
		);
		if ("thinkingBudget" in expected && expected.thinkingBudget > 0)
			assert.ok(
				payload.config.maxOutputTokens >= expected.thinkingBudget + 1024,
			);
	}
});

test("Google AI Ultra sends a direct lowercase thinking level, including mandatory thinking with no effort", async () => {
	for (const [id, effort, level, maxTokens] of [
		["gemini-4-hydrogen", "medium", "medium", 9216],
		["gemini-4-hydrogen", null, "low", 3072],
		["gemini-helium", "max", "xhigh", 17408],
		["gemini-helium", null, "minimal", 2048],
	] as const) {
		const payload = await rewritePayload(
			GOOGLE_AI_ULTRA_MODELS[id],
			effort,
			streamGoogleInteractions,
		);
		assert.deepEqual(payload.generation_config, {
			thinking_level: level,
			thinking_summaries: "auto",
			max_output_tokens: maxTokens,
		});
	}
});

test("raw Bedrock thinking reserves answer tokens on budget and adaptive Claude", async () => {
	for (const id of [
		"anthropic.claude-sonnet-4-20250514-v1:0",
		"anthropic.claude-sonnet-4-6",
	]) {
		const model: any = {
			provider: "amazon-bedrock",
			id,
			name: id,
			api: "bedrock-converse-stream",
			reasoning: true,
			maxTokens: 16384,
			contextWindow: 200000,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const context = {
			messages: [
				{ role: "user" as const, content: "fix the parser", timestamp: 0 },
			],
		};
		const options = completionOptions(
			model,
			DEFAULTS,
			new AbortController().signal,
			context,
			40,
		);
		let payload: any;
		const response = await streamBedrock(model, normalizeContext(context), {
			...options,
			region: "us-east-1",
			bearerToken: "offline-test",
			onPayload(value) {
				payload = value;
				throw new Error("payload captured before networking");
			},
		}).result();
		assert.match(response.errorMessage ?? "", /payload captured/);
		const thinking = payload.additionalModelRequestFields.thinking;
		assert.equal(thinking.type, id.endsWith("4-6") ? "adaptive" : "enabled");
		if (thinking.type === "enabled")
			assert.ok(
				payload.inferenceConfig.maxTokens >= thinking.budget_tokens + 1024,
			);
	}
});
