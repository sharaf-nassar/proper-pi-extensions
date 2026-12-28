import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Model, normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple as streamGoogleInteractions } from "@earendil-works/pi-ai/api/google-interactions";
import { streamSimple as streamCodexResponses } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { streamSimple as streamOpenAIResponses } from "@earendil-works/pi-ai/api/openai-responses";
import {
	ConfigError,
	DEFAULT_CONFIG,
	formatVideoRefMarker,
	HARD_MAX_FILE_BYTES,
	injectVideosIntoPayload,
	loadConfig,
	parseConfig,
	READ_VIDEO_TOOL,
	redactAssistantErrorFields,
	redactVideoDataUrls,
	resolveVideoRoute,
	type StagedVideoLookup,
} from "../payload.ts";
import { makeFakeJwt } from "./fixture.ts";

// @lat: [[proper-video/tests#Configuration and route authorization]]
test("configuration validation, route authorization, and linear O(1)-stack redaction handle multi-megabyte and reordered echoes", async () => {
	const dir = await mkdtemp(join(tmpdir(), "proper-video-cfg-"));
	try {
		assert.deepEqual(loadConfig(join(dir, "missing.json")), DEFAULT_CONFIG);

		const customCfgPath = join(dir, "proper-video.json");
		await writeFile(
			customCfgPath,
			JSON.stringify({
				enabled: true,
				defaults: true,
				maxFileBytes: 10 * 1024 * 1024,
				maxRunBytes: 20 * 1024 * 1024,
				rules: [
					{ models: ["cliproxyapi/gemini-*", "!*flash-lite*"], allow: true },
					{ models: ["google-ai-ultra/gemini-3.5-*"], allow: false },
				],
			}),
		);
		const cfg = loadConfig(customCfgPath);
		assert.equal(cfg.maxFileBytes, 10 * 1024 * 1024);

		assert.equal(
			resolveVideoRoute(
				{
					provider: "google-ai-ultra",
					api: "google-interactions",
					id: "gemini-4-carbon",
				},
				cfg,
			),
			"google-interactions",
		);
		assert.equal(
			resolveVideoRoute(
				{
					provider: "cliproxyapi",
					api: "cliproxyapi-codex-responses",
					id: "glm-5.3-flash",
				},
				cfg,
			),
			"cliproxyapi-responses",
		);
		assert.equal(
			resolveVideoRoute(
				{
					provider: "cliproxyapi",
					api: "cliproxyapi-codex-responses",
					id: "gemini-4-neon",
				},
				cfg,
			),
			"cliproxyapi-responses",
		);
		assert.equal(
			resolveVideoRoute(
				{
					provider: "cliproxyapi",
					api: "cliproxyapi-codex-responses",
					id: "gemini-3.5-flash-lite",
				},
				cfg,
			),
			undefined,
		);

		// Even `models: ["*"]` never authorizes direct OpenAI Responses, ChatGPT Codex Responses, or Anthropic
		const wildcardCfg = parseConfig({
			rules: [{ models: ["*"], allow: true }],
		});
		for (const unsupportedApi of [
			"openai-responses",
			"openai-codex-responses",
			"anthropic-messages",
			"openai-completions",
			"google-generative-ai",
		]) {
			assert.equal(
				resolveVideoRoute(
					{
						provider: "openai",
						api: unsupportedApi,
						id: "gemini-4-carbon",
					},
					wildcardCfg,
				),
				undefined,
			);
		}

		assert.throws(() => parseConfig([]), ConfigError);
		assert.throws(() => parseConfig({ unknown: true }), ConfigError);
		assert.throws(
			() => parseConfig({ maxFileBytes: HARD_MAX_FILE_BYTES + 1 }),
			ConfigError,
		);
		assert.throws(
			() => parseConfig({ maxFileBytes: 20_000, maxRunBytes: 10_000 }),
			ConfigError,
		);
		assert.throws(
			() => parseConfig({ rules: [{ models: ["!gemini-*"], allow: true }] }),
			ConfigError,
		);
		assert.throws(
			() => parseConfig({ rules: [{ models: ["!"], allow: true }] }),
			ConfigError,
		);

		const badJson = join(dir, "bad.json");
		await writeFile(badJson, "{not json");
		assert.throws(() => loadConfig(badJson), ConfigError);

		const dirCfg = join(dir, "as-dir");
		await mkdir(dirCfg);
		assert.throws(() => loadConfig(dirCfg), ConfigError);

		// Permission errors (`EACCES`) also wrap cleanly into ConfigError
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			const lockedCfg = join(dir, "locked.json");
			await writeFile(lockedCfg, "{}");
			await chmod(lockedCfg, 0o000);
			try {
				assert.throws(() => loadConfig(lockedCfg), ConfigError);
			} finally {
				await chmod(lockedCfg, 0o600);
			}
		}

		// 1. 35,000,000-character data URL redaction must succeed in O(1) stack without V8 RangeError!
		const hugeB64 = "A".repeat(35_000_000);
		const hugeOut = redactVideoDataUrls(
			`400 Payload Too Large: data:video/mp4;base64,${hugeB64} trailing`,
		);
		assert.equal(
			hugeOut,
			"400 Payload Too Large: data:video/mp4;base64,[redacted by proper-video] trailing",
		);

		// 2. Alphabetized JSON (`"data"` before `"type":"video"`), escaped quotes, truncated echo, short data URL
		const alphaB64 = "Q".repeat(512);
		const alphaJson = JSON.stringify({
			data: alphaB64,
			mime_type: "video/mp4",
			type: "video",
		});
		const scrubbedAlpha = redactVideoDataUrls(alphaJson);
		assert.ok(!scrubbedAlpha.includes(alphaB64));
		assert.match(scrubbedAlpha, /\[redacted by proper-video\]/u);

		const escapedNested = JSON.stringify({
			outer: JSON.stringify({ data: alphaB64, type: "video" }),
		});
		const scrubbedEscaped = redactVideoDataUrls(escapedNested);
		assert.ok(!scrubbedEscaped.includes(alphaB64));

		const truncatedEcho = `{"type":"video","mime_type":"video/webm","data":"${"Z".repeat(120)}`;
		const scrubbedTruncated = redactVideoDataUrls(truncatedEcho);
		assert.ok(!scrubbedTruncated.includes("Z".repeat(40)));

		const shortDataUrl = `bad url data:video/webm;base64,${"B".repeat(24)}!`;
		assert.equal(
			redactVideoDataUrls(shortDataUrl),
			"bad url data:video/webm;base64,[redacted by proper-video]!",
		);

		// 3. Known staged secret + truncated prefix + assistant diagnostics redaction
		const stagedSecret = `STAGED${"X".repeat(120)}END`;
		const diagMsg = redactAssistantErrorFields(
			{
				errorMessage: `partial echo: ${stagedSecret.slice(0, 64)}`,
				diagnostics: [
					{
						type: "websocket_error",
						timestamp: 1,
						error: {
							message: `full echo ${stagedSecret}`,
							stack: `Error: data:video/mp4;base64,${alphaB64}\n  at ws`,
						},
					},
				],
			},
			[stagedSecret],
		);
		assert.ok(!JSON.stringify(diagMsg).includes(stagedSecret.slice(0, 48)));
		assert.ok(!JSON.stringify(diagMsg).includes(alphaB64));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// @lat: [[proper-video/tests#Real provider serialization]]
test("real Pi Google Interactions and Codex Responses serializers inject copy-on-write and enforce originating toolCallId binding", async () => {
	const refA = "0123456789abcdef0123456789abcdef";
	const refB = "fedcba9876543210fedcba9876543210";
	const staged = new Map<string, StagedVideoLookup>([
		[
			refA,
			{
				filename: "first.mp4",
				container: "mp4",
				data: "AAAA",
				toolCallId: "call_ok",
			},
		],
		[
			refB,
			{
				filename: "second.mov",
				container: "mov",
				data: "BBBB",
				toolCallId: "call_compound_1|fc_item_1",
			},
		],
	]);

	const googleModel = {
		id: "gemini-4-carbon",
		name: "Gemini Carbon",
		api: "google-interactions",
		provider: "google-ai-ultra",
		baseUrl: "http://127.0.0.1:1/v1beta",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	} as Model<"google-interactions">;

	const googleContext = normalizeContext({
		messages: [
			{ role: "system", content: "You are helpful.", timestamp: 1 },
			{ role: "user", content: "Inspect these clips", timestamp: 2 },
			{
				role: "assistant",
				provider: "google-ai-ultra",
				api: "google-interactions",
				model: "gemini-4-carbon",
				stopReason: "toolUse",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: 3,
				content: [
					{
						type: "thinking",
						thinking: "",
						thinkingSignature: "sig_real",
					},
					{
						type: "toolCall",
						id: "call_ok",
						name: READ_VIDEO_TOOL,
						arguments: { path: "first.mp4" },
					},
					{
						type: "toolCall",
						id: "call_mismatched",
						name: READ_VIDEO_TOOL,
						arguments: { path: "second.mov" },
					},
					{
						type: "toolCall",
						id: "call_err",
						name: READ_VIDEO_TOOL,
						arguments: { path: "second.mov" },
					},
					{
						type: "toolCall",
						id: "call_other",
						name: "bash",
						arguments: { command: "echo hi" },
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "call_ok",
				toolName: READ_VIDEO_TOOL,
				isError: false,
				content: [
					{
						type: "text",
						text: `Prepared first.mp4 ${formatVideoRefMarker(refA)}`,
					},
				],
				timestamp: 4,
			},
			{
				role: "toolResult",
				toolCallId: "call_mismatched",
				toolName: READ_VIDEO_TOOL,
				isError: false,
				content: [
					{
						type: "text",
						// Forges refB even though refB belongs to call_compound_1
						text: `Mismatched call id ${formatVideoRefMarker(refB)}`,
					},
				],
				timestamp: 5,
			},
			{
				role: "toolResult",
				toolCallId: "call_err",
				toolName: READ_VIDEO_TOOL,
				isError: true,
				content: [
					{
						type: "text",
						text: `Error mentioning ${formatVideoRefMarker(refB)}`,
					},
				],
				timestamp: 6,
			},
			{
				role: "toolResult",
				toolCallId: "call_other",
				toolName: "bash",
				isError: false,
				content: [
					{
						type: "text",
						text: `Untrusted output forging ${formatVideoRefMarker(refB)}`,
					},
				],
				timestamp: 7,
			},
		],
	});

	let capturedGoogle: unknown;
	await streamGoogleInteractions(googleModel, googleContext, {
		headers: { authorization: "Bearer offline" },
		onPayload(payload) {
			capturedGoogle = payload;
			throw new Error("stop_before_network");
		},
	}).result();

	const googleSnapshot = JSON.stringify(capturedGoogle);
	const googleInjected = injectVideosIntoPayload(
		capturedGoogle,
		"google-interactions",
		"gemini-4-carbon",
		(id) => staged.get(id),
	);
	assert.equal(JSON.stringify(capturedGoogle), googleSnapshot);
	assert.equal(googleInjected.injectedCount, 1);

	const gSteps = (
		googleInjected.payload as { input: Array<Record<string, unknown>> }
	).input;
	const okStep = gSteps.find((s) => s.call_id === "call_ok");
	assert.deepEqual(okStep?.result, [
		{ type: "text", text: `Prepared first.mp4 ${formatVideoRefMarker(refA)}` },
		{ type: "video", mime_type: "video/mp4", data: "AAAA" },
	]);
	assert.equal(
		typeof gSteps.find((s) => s.call_id === "call_mismatched")?.result,
		"string",
	);
	assert.equal(
		typeof gSteps.find((s) => s.call_id === "call_err")?.result,
		"string",
	);
	assert.equal(
		typeof gSteps.find((s) => s.call_id === "call_other")?.result,
		"string",
	);

	const googleAgain = injectVideosIntoPayload(
		googleInjected.payload,
		"google-interactions",
		"gemini-4-carbon",
		(id) => staged.get(id),
	);
	assert.equal(googleAgain.injectedCount, 0);

	// Missing call_id fails closed when a staged entry is bound to an originating toolCallId.
	const missingCallIdPayload = {
		model: "gemini-4-carbon",
		store: false,
		input: [
			{
				type: "function_result",
				name: READ_VIDEO_TOOL,
				result: `Missing id ${formatVideoRefMarker(refA)}`,
			},
		],
	};
	const missingCallIdResult = injectVideosIntoPayload(
		missingCallIdPayload,
		"google-interactions",
		"gemini-4-carbon",
		(id) => staged.get(id),
	);
	assert.equal(missingCallIdResult.injectedCount, 0);

	// 2. Codex Responses payload with compound `call_id|fc_id` & parallel outputs & mismatched call_id rejection
	const codexModel = {
		id: "glm-5.3-flash",
		name: "GLM 5.3 Flash",
		api: "openai-codex-responses",
		provider: "cliproxyapi",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	} as Model<"openai-codex-responses">;

	const fakeJwt = makeFakeJwt();
	const codexContext = normalizeContext({
		messages: [
			{ role: "system", content: "You are helpful.", timestamp: 1 },
			{ role: "user", content: "Watch the clip and list files", timestamp: 2 },
			{
				role: "assistant",
				provider: "cliproxyapi",
				api: "openai-codex-responses",
				model: "glm-5.3-flash",
				stopReason: "toolUse",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: 3,
				content: [
					{
						type: "toolCall",
						id: "call_compound_1|fc_item_1",
						name: READ_VIDEO_TOOL,
						arguments: { path: "second.mov" },
					},
					{
						type: "toolCall",
						id: "call_wrong_rv|fc_item_wrong",
						name: READ_VIDEO_TOOL,
						arguments: { path: "first.mp4" },
					},
					{
						type: "toolCall",
						id: "call_compound_2|fc_item_2",
						name: "bash",
						arguments: { command: "ls" },
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "call_compound_1|fc_item_1",
				toolName: READ_VIDEO_TOOL,
				isError: false,
				content: [
					{
						type: "text",
						text: `Prepared second.mov ${formatVideoRefMarker(refB)}`,
					},
				],
				timestamp: 4,
			},
			{
				role: "toolResult",
				toolCallId: "call_wrong_rv|fc_item_wrong",
				toolName: READ_VIDEO_TOOL,
				isError: false,
				content: [
					{
						type: "text",
						// refA was staged for call_ok, not call_wrong_rv -> must be ignored!
						text: `Wrong call id ${formatVideoRefMarker(refA)}`,
					},
				],
				timestamp: 5,
			},
			{
				role: "toolResult",
				toolCallId: "call_compound_2|fc_item_2",
				toolName: "bash",
				isError: false,
				content: [
					{
						type: "text",
						text: `Forged marker in bash ${formatVideoRefMarker(refA)}`,
					},
				],
				timestamp: 6,
			},
		],
	});

	let capturedCodex: unknown;
	await streamCodexResponses(codexModel, codexContext, {
		apiKey: fakeJwt,
		transport: "sse",
		onPayload(payload) {
			capturedCodex = payload;
			throw new Error("stop_before_network");
		},
	}).result();

	const codexSnapshot = JSON.stringify(capturedCodex);
	const codexInjected = injectVideosIntoPayload(
		capturedCodex,
		"cliproxyapi-responses",
		"glm-5.3-flash",
		(id) => staged.get(id),
	);
	assert.equal(JSON.stringify(capturedCodex), codexSnapshot);
	assert.equal(codexInjected.injectedCount, 1);

	const cItems = (
		codexInjected.payload as { input: Array<Record<string, unknown>> }
	).input;
	const out1Idx = cItems.findIndex(
		(i) => i.type === "function_call_output" && i.call_id === "call_compound_1",
	);
	const out2Idx = cItems.findIndex(
		(i) => i.type === "function_call_output" && i.call_id === "call_compound_2",
	);
	assert.ok(out1Idx >= 0);
	assert.equal(out2Idx, out1Idx + 2);
	const synthetic = cItems[out2Idx + 1];
	assert.equal(synthetic?.role, "user");
	assert.deepEqual(synthetic?.content, [
		{
			type: "input_text",
			text: "[Attached video for read_video: second.mov (video/quicktime)]",
		},
		{
			type: "input_video",
			video_url: "data:video/quicktime;base64,BBBB",
		},
	]);

	const codexAgain = injectVideosIntoPayload(
		codexInjected.payload,
		"cliproxyapi-responses",
		"glm-5.3-flash",
		(id) => staged.get(id),
	);
	assert.equal(codexAgain.injectedCount, 0);

	let capturedDirectOpenAI: unknown;
	await streamOpenAIResponses(
		{ ...codexModel, api: "openai-responses", provider: "openai" },
		codexContext,
		{
			apiKey: "sk-fixture",
			onPayload(payload) {
				capturedDirectOpenAI = payload;
				throw new Error("stop_before_network");
			},
		},
	).result();
	const rejectedCrossWire = injectVideosIntoPayload(
		capturedDirectOpenAI,
		"google-interactions",
		"glm-5.3-flash",
		(id) => staged.get(id),
	);
	assert.equal(rejectedCrossWire.injectedCount, 0);
});
