import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	attachVideoToPayload,
	ConfigError,
	DEFAULT_CONFIG,
	HARD_MAX_FILE_BYTES,
	loadConfig,
	parseConfig,
	redactVideoDataUrls,
	resolveVideoRoute,
} from "../payload.ts";

// @lat: [[proper-video/tests#Configuration and route authorization]]
test("configuration validation, route resolution, and linear O(1)-stack redaction handle multi-megabyte and reordered echoes", async () => {
	const dir = await mkdtemp(join(tmpdir(), "proper-video-cfg-"));
	try {
		assert.deepEqual(loadConfig(join(dir, "missing.json")), DEFAULT_CONFIG);

		const customCfgPath = join(dir, "proper-video.json");
		await writeFile(
			customCfgPath,
			JSON.stringify({
				enabled: true,
				defaults: true,
				model: "antigravity/gemini-4-neon",
				maxFileBytes: 10 * 1024 * 1024,
				rules: [
					{ models: ["cliproxyapi/gemini-*", "!*flash-lite*"], allow: true },
					{ models: ["google-ai-ultra/gemini-3.5-*"], allow: false },
				],
			}),
		);
		const cfg = loadConfig(customCfgPath);
		assert.equal(cfg.maxFileBytes, 10 * 1024 * 1024);
		assert.deepEqual(cfg.model, {
			provider: "antigravity",
			id: "gemini-4-neon",
		});
		// A model id may itself contain slashes; only the first one splits.
		assert.deepEqual(parseConfig({ model: "openrouter/google/gemini" }).model, {
			provider: "openrouter",
			id: "google/gemini",
		});
		for (const model of ["gemini", "/gemini", "google/", "a b/c", 7]) {
			assert.throws(() => parseConfig({ model }), ConfigError);
		}

		assert.deepEqual(
			resolveVideoRoute(
				{
					provider: "google-ai-ultra",
					api: "google-interactions",
					id: "gemini-4-carbon",
				},
				cfg,
			),
			{ kind: "wire", wire: "google-interactions" },
		);
		assert.deepEqual(
			resolveVideoRoute(
				{
					provider: "cliproxyapi",
					api: "cliproxyapi-codex-responses",
					id: "glm-5.3-flash",
				},
				cfg,
			),
			{ kind: "wire", wire: "cliproxyapi-responses" },
		);
		assert.deepEqual(
			resolveVideoRoute(
				{
					provider: "cliproxyapi",
					api: "cliproxyapi-codex-responses",
					id: "gemini-4-neon",
				},
				cfg,
			),
			{ kind: "wire", wire: "cliproxyapi-responses" },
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

		assert.equal(
			resolveVideoRoute(
				{
					provider: "google-ai-ultra",
					api: "google-interactions",
					id: "gemini-4-carbon",
				},
				parseConfig({ enabled: false }),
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
		// The per-run byte budget went away with run-scoped attachments.
		assert.throws(() => parseConfig({ maxRunBytes: 10_000 }), ConfigError);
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

		// 3. A known payload is removed whole or by its first 48 characters when truncated
		const stagedSecret = `STAGED${"X".repeat(120)}END`;
		for (const echo of [stagedSecret, stagedSecret.slice(0, 64)]) {
			const scrubbed = redactVideoDataUrls(`echo: ${echo}`, [stagedSecret]);
			assert.ok(!scrubbed.includes(stagedSecret.slice(0, 48)));
			assert.match(scrubbed, /\[redacted by proper-video\]/u);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// @lat: [[proper-video/tests#Wire requests]]
test("the video is added to the last user message of each wire's payload without touching the original", () => {
	const video = { mimeType: "video/mp4", data: "QUJD" };

	const interactions = {
		model: "gemini-4-carbon",
		input: [
			{ type: "user_input", content: [{ type: "text", text: "earlier" }] },
			{ type: "model_output", content: [{ type: "text", text: "reply" }] },
			{ type: "user_input", content: [{ type: "text", text: "question" }] },
		],
	};
	const frozen = JSON.stringify(interactions);
	assert.deepEqual(
		attachVideoToPayload(interactions, "google-interactions", video)?.input,
		[
			interactions.input[0],
			interactions.input[1],
			{
				type: "user_input",
				content: [
					{ type: "text", text: "question" },
					{ type: "video", mime_type: "video/mp4", data: "QUJD" },
				],
			},
		],
	);
	assert.equal(JSON.stringify(interactions), frozen);

	// A Responses user turn may carry its text as a bare string.
	for (const content of [
		"question",
		[{ type: "input_text", text: "question" }],
	]) {
		assert.deepEqual(
			attachVideoToPayload(
				{ model: "glm-5.3-flash", input: [{ role: "user", content }] },
				"cliproxyapi-responses",
				video,
			)?.input,
			[
				{
					role: "user",
					content: [
						{ type: "input_text", text: "question" },
						{ type: "input_video", video_url: "data:video/mp4;base64,QUJD" },
					],
				},
			],
		);
	}

	// An unrecognized payload is reported, never sent without its video.
	for (const payload of [
		null,
		"text",
		{ model: "m" },
		{ model: "m", input: "question" },
		{ model: "m", input: [{ role: "assistant", content: [] }] },
		{ model: "m", input: [{ role: "user", content: 7 }] },
		{ model: "m", input: [{ type: "user_input", content: [] }] },
	]) {
		assert.equal(
			attachVideoToPayload(payload, "cliproxyapi-responses", video),
			undefined,
		);
	}
});
