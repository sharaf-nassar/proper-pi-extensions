import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
	DEFAULT_CONFIG,
	parseConfig,
	resolveNativeRoute,
	resolveVideoRoute,
} from "../payload.ts";
import { createVideoSession, makeSyntheticMp4 } from "./fixture.ts";

const STATIC_LINE = "Use read_video instead of read for local video files";
const SNIPPET = "- read_video:";
const NATIVE_LINE = "open them directly with your native read_file tool";
const LIMITS_LINE = "only the most recent video read stays visible";

// @lat: [[proper-video/tests#Native agent routes]]
test("models served by an agent bridge are pointed at the agent's own file tool, per run and per model", async (t) => {
	const helium = {
		provider: "antigravity",
		api: "agy-bridge",
		id: "gemini-helium",
	};
	const claude = { ...helium, id: "claude-sonnet-5-5" };
	assert.equal(resolveNativeRoute(helium, DEFAULT_CONFIG)?.tool, "read_file");
	assert.equal(resolveNativeRoute(claude, DEFAULT_CONFIG), undefined);
	// Nothing is ever injected on this api, whatever the rules say.
	const allowAll = parseConfig({ rules: [{ models: ["*"], allow: true }] });
	assert.equal(resolveVideoRoute(helium, allowAll), undefined);
	assert.equal(resolveNativeRoute(claude, allowAll)?.tool, "read_file");
	assert.equal(
		resolveNativeRoute(
			helium,
			parseConfig({ rules: [{ models: ["antigravity/*"], allow: false }] }),
		),
		undefined,
	);
	assert.equal(
		resolveNativeRoute(helium, parseConfig({ enabled: false })),
		undefined,
	);
	// The same model id on an api Pi serializes itself is not a native route.
	assert.equal(
		resolveNativeRoute(
			{ ...helium, api: "google-interactions" },
			DEFAULT_CONFIG,
		),
		undefined,
	);

	const h = await createVideoSession(t, {
		model: { provider: "antigravity", id: "gemini-helium" },
	});
	const clip = makeSyntheticMp4({ durationSeconds: 4 });
	const clipBase64 = clip.toString("base64");
	await writeFile(join(h.dir, "clip.mp4"), clip);
	await mkdir(join(h.dir, "folder.mp4"));
	await writeFile(join(h.dir, "empty.mp4"), Buffer.alloc(0));
	const prompt = (index: number) =>
		String(h.wireRequests[index]?.body.systemPrompt);
	const lastResult = (index: number) => {
		const messages = (h.wireRequests[index]?.body.messages ?? []) as Array<{
			role: string;
		}>;
		return JSON.stringify(
			messages.findLast((message) => message.role === "toolResult"),
		);
	};

	// 1. Gemini through the bridge: told up front, and again by the guard and the tool.
	h.enqueue(
		{ kind: "tool", id: "call_r", name: "read", args: { path: "clip.MP4" } },
		{
			kind: "tool",
			id: "call_v",
			name: "read_video",
			args: { path: "@clip.mp4" },
		},
		{
			kind: "tool",
			id: "call_missing",
			name: "read_video",
			args: { path: "absent.mp4" },
		},
		{
			kind: "tool",
			id: "call_dir",
			name: "read_video",
			args: { path: "folder.mp4" },
		},
		{
			kind: "tool",
			id: "call_empty",
			name: "read_video",
			args: { path: "empty.mp4" },
		},
		{ kind: "text", text: "watched it natively" },
	);
	await h.session.prompt("What is in clip.mp4?");
	assert.equal(h.wireRequests.length, 6);
	assert.ok(prompt(0).includes(NATIVE_LINE));
	assert.ok(!prompt(0).includes(STATIC_LINE));
	assert.ok(!prompt(0).includes(SNIPPET));
	assert.ok(prompt(0).includes(LIMITS_LINE));
	// Pi rebuilds the prompt before each later turn; the edit must outlive the first.
	assert.ok(prompt(5).includes(NATIVE_LINE));
	assert.ok(prompt(5).includes(LIMITS_LINE));
	assert.ok(!prompt(5).includes(SNIPPET));
	assert.match(lastResult(1), /"isError":true/u);
	assert.match(
		lastResult(1),
		/cannot be read as text with read\. Open it with your native read_file tool/u,
	);
	assert.ok(lastResult(2).includes(`Open ${join(h.dir, "clip.mp4")} with`));
	assert.match(lastResult(2), /native read_file tool/u);
	assert.match(lastResult(3), /"isError":true/u);
	assert.match(lastResult(3), /Video file not found/u);
	assert.match(lastResult(4), /"isError":true/u);
	assert.match(lastResult(4), /not a regular file/u);
	assert.match(lastResult(5), /"isError":true/u);
	assert.match(lastResult(5), /empty/u);
	// No bytes are read into the session or any request on this route.
	assert.ok(!JSON.stringify(h.wireRequests).includes(clipBase64));
	assert.deepEqual(h.notices, []);

	// 2. Claude through the same bridge cannot take video: say nothing, promise nothing.
	await h.session.setModel(h.getModel("antigravity", "claude-sonnet-5-5"));
	h.enqueue(
		{ kind: "tool", id: "call_r2", name: "read", args: { path: "clip.mp4" } },
		{
			kind: "tool",
			id: "call_v2",
			name: "read_video",
			args: { path: "clip.mp4" },
		},
		{ kind: "text", text: "no video here" },
	);
	await h.session.prompt("Try again");
	assert.ok(!prompt(6).includes(NATIVE_LINE));
	assert.ok(!prompt(6).includes(STATIC_LINE));
	assert.ok(!prompt(6).includes(SNIPPET));
	assert.ok(!prompt(6).includes(LIMITS_LINE));
	assert.ok(!prompt(8).includes(STATIC_LINE));
	assert.ok(!prompt(8).includes(SNIPPET));
	assert.match(lastResult(7), /This model has no native video input/u);
	assert.match(lastResult(8), /does not support native video input/u);

	// 3. Back on a route Pi serializes: the stock lines return, so the edit is per run.
	await h.session.setModel(h.getModel("google-ai-ultra", "gemini-4-carbon"));
	h.enqueue({ kind: "text", text: "ok" });
	await h.session.prompt("And now?");
	const injectRequest = JSON.stringify(h.wireRequests.at(-1)?.body);
	assert.equal(h.wireRequests.at(-1)?.provider, "google-ai-ultra");
	assert.ok(injectRequest.includes(STATIC_LINE));
	assert.ok(injectRequest.includes(SNIPPET));
	assert.ok(!injectRequest.includes(NATIVE_LINE));

	// 4. Blocked media: neither the prompt, the read guard, nor read_video advertises the native tool.
	const blocked = await createVideoSession(t, {
		model: { provider: "antigravity", id: "gemini-helium" },
		settings: { images: { autoResize: true, blockImages: true } },
	});
	await writeFile(join(blocked.dir, "clip.mp4"), clip);
	blocked.enqueue(
		{
			kind: "tool",
			id: "call_br",
			name: "read",
			args: { path: "clip.mp4" },
		},
		{
			kind: "tool",
			id: "call_b",
			name: "read_video",
			args: { path: "clip.mp4" },
		},
		{ kind: "text", text: "blocked" },
	);
	await blocked.session.prompt("Watch clip.mp4");
	const blockedPrompt = String(blocked.wireRequests[0]?.body.systemPrompt);
	assert.ok(!blockedPrompt.includes(NATIVE_LINE));
	assert.ok(!blockedPrompt.includes(STATIC_LINE));
	const blockedLaterPrompt = String(blocked.wireRequests[2]?.body.systemPrompt);
	assert.ok(!blockedLaterPrompt.includes(STATIC_LINE));
	assert.ok(!blockedLaterPrompt.includes(SNIPPET));
	const blockedLastResult = (index: number) => {
		const messages = (blocked.wireRequests[index]?.body.messages ??
			[]) as Array<{ role: string }>;
		return JSON.stringify(
			messages.findLast((message) => message.role === "toolResult"),
		);
	};
	assert.match(blockedLastResult(1), /images\.blockImages/u);
	assert.ok(!blockedLastResult(1).includes("read_file"));
	assert.ok(!blockedLastResult(1).includes("Call read_video"));
	assert.match(blockedLastResult(2), /images\.blockImages/u);

	// Virtual selection under blocked media also strips read_video prompt lines.
	blocked.modelRuntime.registerProvider("router", {
		api: "pi-virtual",
		baseUrl: "http://127.0.0.1:1/virtual",
		apiKey: "unused",
		models: [
			{
				id: "auto",
				name: "Virtual Auto",
				reasoning: false,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 16_384,
			},
		],
	});
	await blocked.session.setModel(blocked.getModel("router", "auto"));
	const virtualBlockedStart =
		await blocked.session.extensionRunner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "hi" },
			{
				cwd: blocked.dir,
				selectedTools: ["read", "read_video"],
				toolSnippets: { read_video: "snippet" },
				toolGuidelines: { read_video: [STATIC_LINE] },
			},
		);
	assert.equal(
		virtualBlockedStart.systemPromptOptions.toolSnippets.read_video,
		"",
	);
	assert.deepEqual(
		virtualBlockedStart.systemPromptOptions.toolGuidelines.read_video,
		[],
	);
});
