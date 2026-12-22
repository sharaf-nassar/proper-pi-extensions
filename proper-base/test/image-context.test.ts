import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { omitPriorTurnImages } from "../src/image-context.ts";
import baseOnly from "./base-only-fixture.ts";

// @lat: [[lat.md/proper-base/tests#Verification#Image context fixture]]
test("images without replay data leave context after their original user turn", () => {
	const oldUser = {
		role: "user",
		content: [
			{ type: "text", text: "inspect this" },
			{ type: "image", data: "old-user-image" },
		],
	};
	const oldTool = {
		role: "toolResult",
		content: [
			{ type: "text", text: "Image Size: 100x100" },
			{ type: "image", data: "old-tool-image" },
		],
	};
	const currentUser = {
		role: "user",
		content: [{ type: "text", text: "next" }],
	};
	const currentTool = {
		role: "toolResult",
		content: [{ type: "image", data: "current-tool-image" }],
	};
	const messages = [oldUser, oldTool, currentUser, currentTool];

	const filtered = omitPriorTurnImages(messages);

	assert.notEqual(filtered, messages);
	assert.deepEqual(filtered[0]?.content, [
		{ type: "text", text: "inspect this" },
		{ type: "text", text: "[image omitted after its original user turn]" },
	]);
	assert.deepEqual(filtered[1]?.content, [
		{ type: "text", text: "Image Size: 100x100" },
		{ type: "text", text: "[image omitted after its original user turn]" },
	]);
	assert.equal(filtered[2], currentUser);
	assert.equal(filtered[3], currentTool);
	assert.equal(oldUser.content[1]?.type, "image");
	assert.equal(oldTool.content[1]?.type, "image");

	const currentTurn = [currentUser, currentTool];
	assert.equal(omitPriorTurnImages(currentTurn), currentTurn);
});

const model = {
	provider: "cliproxyapi",
	api: "cliproxyapi-codex-responses",
	id: "gpt-6.3-astra",
};
const signed = {
	role: "assistant",
	provider: model.provider,
	api: model.api,
	model: model.id,
	content: [{ type: "thinking", thinking: "", thinkingSignature: "opaque" }],
};
const user = { role: "user", content: "follow-up" };
const image = { role: "toolResult", content: [{ type: "image", data: "PNG" }] };

test("only images seen before replay data in their own turn stay on follow-up", () => {
	const attachment = { ...image, role: "user" };
	const messages = [user, image, user, attachment, image, signed, image, user];
	const replay = omitPriorTurnImages(messages, model);
	assert.notEqual(replay[1], image);
	assert.equal(replay[3], attachment);
	assert.equal(replay[4], image);
	assert.notEqual(replay[6], image);
	const later = omitPriorTurnImages([...messages, signed, user], model);
	assert.deepEqual(later.slice(0, replay.length), replay);
	assert.deepEqual(omitPriorTurnImages(replay, model), replay);
});

test("replay includes redacted thinking, tool thought signatures and Google signed text", () => {
	for (const [api, block] of [
		["anthropic-messages", { type: "thinking", redacted: true }],
		["google-generative-ai", { type: "toolCall", thoughtSignature: "opaque" }],
		["google-generative-ai", { type: "text", textSignature: "opaque" }],
		["google-vertex", { type: "text", textSignature: "opaque" }],
	] as const) {
		const messages = [image, { ...signed, api, content: [block] }, user];
		assert.equal(omitPriorTurnImages(messages, { ...model, api }), messages);
	}
});

test("a split tool loop retains signed image history only for its original model", () => {
	const messages = [
		{ role: "compactionSummary", summary: "progress" },
		image,
		signed,
		user,
	];
	assert.equal(omitPriorTurnImages(messages, model), messages);
	for (const other of [
		{ provider: "other" },
		{ api: "other" },
		{ id: "other" },
	]) {
		assert.notEqual(
			omitPriorTurnImages(messages, { ...model, ...other })[1],
			image,
		);
	}
	for (const response of [
		{ ...signed, stopReason: "error" },
		{ ...signed, stopReason: "aborted" },
		{ ...signed, content: [{ type: "thinking", thinking: "unsigned" }] },
		{
			...signed,
			content: [{ type: "text", textSignature: "ordinary message id" }],
		},
	])
		assert.notEqual(
			omitPriorTurnImages([image, response, user], model)[0],
			image,
		);
});

test("virtual model replay follows the physical request, not the last route", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "proper-image-route-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const runtime = await ModelRuntime.create({
		refreshOnCreate: false,
		modelsPath: null,
	});
	t.after(() => runtime.dispose());
	await runtime.setRuntimeApiKey("openai", "test-key");
	const original = runtime.getModel("openai", "gpt-6.3-astra");
	const other = runtime.getModel("openai", "gpt-5.5");
	assert.ok(original && other);
	let physical = original;
	runtime.registerVirtualModel({
		provider: "test",
		id: "auto",
		name: "auto",
		route: () => ({ model: physical, thinkingLevel: "medium" }),
	});
	const virtual = runtime.getModel("test", "auto");
	assert.ok(virtual);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
	});
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [baseOnly],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		model: virtual,
		modelRuntime: runtime,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
		resourceLoader: loader,
	});
	const prepare = session.agent.prepareRequest;
	t.after(async () => {
		await session.extensionRunner.emit({
			type: "session_shutdown",
			reason: "quit",
		});
		assert.equal(session.agent.prepareRequest, prepare);
		session.dispose();
	});
	await session.extensionRunner.emit({
		type: "session_start",
		reason: "startup",
	});
	const seen: boolean[] = [];
	session.agent.streamFunction = (target, context) => {
		seen.push(
			context.messages.some(
				(message) =>
					Array.isArray(message.content) &&
					message.content.some((part) => part.type === "image"),
			),
		);
		const stream = createAssistantMessageEventStream();
		stream.push({
			type: "done",
			reason: "stop",
			message: {
				role: "assistant",
				model: target.id,
				provider: target.provider,
				api: target.api,
				stopReason: "stop",
				timestamp: Date.now(),
				content: [
					{ type: "thinking", thinking: "", thinkingSignature: "opaque" },
					{ type: "text", text: "Done" },
				],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		});
		return stream;
	};
	await session.prompt("inspect", {
		images: [
			{
				type: "image",
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			},
		],
	});
	await session.prompt("continue");
	physical = other;
	await session.prompt("switch");
	assert.deepEqual(seen, [true, true, false]);
});
