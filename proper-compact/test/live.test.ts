import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, saveConfig } from "../compact.ts";
import {
	addTool,
	assistant,
	checkpoint,
	fixture,
	model,
	noUsage,
	response,
	usage,
	user,
} from "./fixture.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const attemptOf = (f: Fixture): any =>
	f.manager.getEntries().findLast((entry) => entry.type === "custom");
const isLive = (call: any[]) => call[1].messages[0].content === "SYSTEM_PROMPT";
const cachedReply = (text?: string) => {
	const reply = response(text);
	Object.assign(reply.usage, { input: 10, cacheRead: 100 });
	return reply;
};
/** A session whose last request is replayable, with a tool result after it. */
async function liveSession(
	f: Fixture,
	reply: any = assistant("Checking."),
	afterHooks?: (messages: any[]) => any[],
) {
	f.manager.appendMessage(user("Fix authorization. Keep the audit log."));
	addTool(f.manager, "early", "EARLY_EVIDENCE");
	const replyId = await f.sendRequest(
		{
			...reply,
			content: [
				{ type: "text", text: "Checking." },
				{
					type: "toolCall",
					id: "late",
					name: "bash",
					arguments: { command: "x" },
				},
			],
		},
		afterHooks,
	);
	f.manager.appendMessage({
		role: "toolResult",
		toolCallId: "late",
		toolName: "bash",
		content: [{ type: "text", text: `LATE_EVIDENCE ${"y".repeat(400)}` }],
		isError: false,
		timestamp: 3,
	});
	return replyId;
}

// @lat: [[proper-compact/tests#Live request reuse]]
test("a warm session replays its own request and appends one instruction", async (t) => {
	const f = await fixture(t);
	await liveSession(f);
	const result = await f.session.compact("KEEP_FOCUS");
	assert.equal(f.calls.length, 1);
	const [selected, { messages }, options] = f.calls[0];
	assert.equal(selected, model);
	assert.deepEqual(
		messages.map((message: any) => message.role),
		[
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"toolResult",
			"user",
		],
	);
	assert.equal(messages[0].content, "SYSTEM_PROMPT");
	assert.match(JSON.stringify(messages[5]), /LATE_EVIDENCE/);
	assert.match(messages[6].content, /comes from the harness, not the user/);
	assert.match(messages[6].content, /KEEP_FOCUS/);
	// Any other parameter could change the provider's cache key.
	assert.equal(options.sessionId, f.manager.getSessionId());
	assert.equal(options.disableContinuation, true);
	for (const key of ["maxTokens", "cacheRetention", "toolChoice"])
		assert.ok(!(key in options), key);
	assert.match(result.summary, /## Goal/);
	assert.match(result.summary, /Keep the audit log\./);
	assert.deepEqual(result.usage, usage);
	assert.equal(result.details.properCompact.source, "live");
	assert.equal(attemptOf(f).data.source, "live");
	assert.deepEqual(f.errors, []);
});

test("replay is skipped whenever the cached prefix is gone or unusable", async (t) => {
	const cases: [string, (f: Fixture, replyId: string) => unknown][] = [
		["no request yet", (f) => f.runner.emit({ type: "session_compact" })],
		["another model selected", (f) => f.runner.emit({ type: "model_select" })],
		["another branch", (f) => f.runner.emit({ type: "session_tree" })],
		[
			"summarizer on another model",
			async (f) => {
				f.registry.getAvailable = () => [model, { ...model, id: "other" }];
				await saveConfig(f.configPath, {
					...DEFAULTS,
					model: `${model.provider}/other`,
				});
			},
		],
		[
			"history edited inside the prefix",
			(f) => {
				const [first] = f.manager.getBranch();
				assert.ok(first);
				f.manager.appendContextEdit(first.id, { content: "Edited request" });
			},
		],
		[
			"a compaction Pi did not announce",
			(f, replyId) => {
				f.manager.appendCompaction("QUIET", replyId, 1000);
				f.manager.appendMessage(assistant("More work"));
				f.manager.appendMessage(user("Retained request. ".repeat(40)));
			},
		],
		[
			"no room to answer",
			(f) => {
				f.runner.getModel = () => ({ ...model, contextWindow: 10_000 });
			},
		],
		[
			"expired cache",
			() => {
				const now = Date.now();
				t.mock.method(Date, "now", () => now + 300_000);
			},
		],
	];
	for (const [name, change] of cases) {
		await t.test(name, async (t) => {
			const f = await fixture(t);
			const replyId = await liveSession(f);
			await change(f, replyId);
			await f.session.compact();
			t.mock.restoreAll();
			assert.equal(f.calls.length, 1);
			assert.ok(!isLive(f.calls[0]));
			assert.equal(attemptOf(f).data.source, "transcript");
			assert.deepEqual(f.errors, []);
		});
	}
	t.mock.restoreAll();
	const f = await fixture(t);
	const uncached = assistant("Checking.");
	uncached.usage.cacheRead = 0;
	await liveSession(f, uncached);
	await f.session.compact();
	assert.ok(!isLive(f.calls[0]), "provider without a prompt cache");
});

test("a request changed after our hook is never rebuilt from the original", async (t) => {
	// Another extension redacts, or Pi hides a tool or blocks an image.
	for (const afterHooks of [
		(messages: any[]) =>
			messages.map((message) =>
				message.role === "user"
					? { ...message, content: "Fix [redacted]." }
					: message,
			),
		(messages: any[]) => messages.filter((_, index) => index !== 1),
		(messages: any[]) =>
			messages.map((message) =>
				message.role === "system"
					? { ...message, content: "OTHER_PROMPT" }
					: message,
			),
	]) {
		const f = await fixture(t);
		await liveSession(f, undefined, afterHooks);
		await f.session.compact();
		assert.equal(f.refused.length, 1);
		assert.deepEqual(f.calls.map(isLive), [false]);
		assert.match(attemptOf(f).data.errors[0], /differs from the one Pi sent/);
		assert.equal(f.fallbacks(), 0);
	}
});

test("images Pi would block are not sent with later messages", async (t) => {
	for (const blocked of [true, false]) {
		const f = await fixture(t);
		if (blocked) f.blockImages();
		await liveSession(f);
		f.manager.appendMessage({
			role: "user",
			content: [{ type: "image", mimeType: "image/png", data: "IMAGE_BYTES" }],
			timestamp: 4,
		});
		await f.session.compact();
		assert.equal(isLive(f.calls[0]), !blocked);
		assert.equal(JSON.stringify(f.calls).includes("IMAGE_BYTES"), !blocked);
	}
});

test("the conversation only goes back to the model that received it", async (t) => {
	const f = await fixture(t);
	const other = { ...model, provider: "other", id: "second" };
	f.manager.appendMessage(user("Shared with the first model."));
	await f.sendRequest(assistant("Cached answer"));
	f.manager.appendMessage(user("ONLY_FOR_SECOND"));
	f.runner.getModel = () => other;
	f.registry.getAvailable = () => [model, other];
	await f.sendRequest({
		...response("", "error"),
		provider: other.provider,
		model: other.id,
		usage: noUsage(),
	});
	f.manager.appendMessage(user("Retained request. ".repeat(40)));
	await f.session.compact();
	assert.deepEqual(
		f.calls.map(([selected]) => selected.id),
		["second"],
	);
	assert.ok(!isLive(f.calls[0]));
});

test("a replay billed as new input is not repeated in the session", async (t) => {
	const f = await fixture(t);
	// The fixture reports 100 new and 10 cached tokens: a miss.
	await liveSession(f);
	await f.session.compact();
	await liveSession(f);
	await f.session.compact();
	assert.deepEqual(f.calls.map(isLive), [true, false]);
	const hit = await fixture(t);
	hit.complete(() => cachedReply());
	for (let i = 0; i < 2; i++) {
		await liveSession(hit);
		await hit.session.compact();
	}
	assert.deepEqual(hit.calls.map(isLive), [true, true]);
});

test("a failed replay falls back to the transcript with usage and reason kept", async (t) => {
	const toolCall = response();
	toolCall.content.push({
		type: "toolCall",
		id: "x",
		name: "bash",
		arguments: {},
	});
	for (const [reply, reason] of [
		[toolCall, /tool call/],
		[response("", "error"), /not complete/],
		[response("I will continue the task."), /envelope/],
	] as const) {
		const f = await fixture(t);
		await liveSession(f);
		f.complete(() => (f.calls.length === 1 ? reply : response()));
		const result = await f.session.compact();
		assert.deepEqual(f.calls.map(isLive), [true, false]);
		assert.equal(result.details.properCompact.source, "transcript");
		assert.equal(result.usage.totalTokens, usage.totalTokens * 2);
		assert.match(attemptOf(f).data.errors[0], reason);
		assert.equal(f.fallbacks(), 0);
		assert.deepEqual(f.notices, []);
	}
});

test("a retry billed as new input also stops later replays", async (t) => {
	const f = await fixture(t);
	await liveSession(f);
	f.complete(() =>
		f.calls.length === 1 ? cachedReply("No envelope") : response(),
	);
	await f.session.compact();
	await liveSession(f);
	await f.session.compact();
	assert.deepEqual(f.calls.map(isLive), [true, true, false]);
});

test("a malformed cached reply is asked for once more before falling back", async (t) => {
	for (const replies of [
		["No envelope", checkpoint("SECOND_TRY")],
		["No envelope", "Still none", checkpoint("FROM_TRANSCRIPT")],
	]) {
		const f = await fixture(t);
		await liveSession(f);
		f.complete(() => cachedReply(replies[f.calls.length - 1]));
		const { summary } = await f.session.compact();
		assert.deepEqual(
			f.calls.map(isLive),
			replies.length === 2 ? [true, true] : [true, true, false],
		);
		assert.match(
			f.calls[1][1].messages.at(-1).content,
			/previous reply was rejected: Summary envelope is missing/,
		);
		assert.match(summary, /SECOND_TRY|FROM_TRANSCRIPT/);
		assert.equal(attemptOf(f).data.errors.length, replies.length - 1);
		assert.equal(f.fallbacks(), 0);
	}
});

test("a stalled replay leaves time for the transcript, but cancellation ends both", async (t) => {
	const f = await fixture(t);
	await saveConfig(f.configPath, { ...DEFAULTS, timeoutMs: 1001 });
	await liveSession(f);
	f.complete(() => (f.calls.length === 1 ? new Promise(() => {}) : response()));
	// Keep the test process alive while AbortSignal.timeout's unref'ed timer runs.
	const keepAlive = setInterval(() => {}, 2000);
	try {
		await f.session.compact();
	} finally {
		clearInterval(keepAlive);
	}
	assert.deepEqual(attemptOf(f).data.errors, ["Live summary timed out."]);

	const cancelled = await fixture(t);
	await liveSession(cancelled);
	cancelled.complete(() => {
		cancelled.session.abortCompaction();
		return new Promise(() => {});
	});
	await assert.rejects(cancelled.session.compact(), /cancelled/i);
	assert.equal(cancelled.calls.length, 1);
	assert.equal(cancelled.fallbacks(), 0);
	assert.deepEqual(cancelled.errors, []);
});

test("a forced system prompt is replayed as the provider received it", async (t) => {
	const f = await fixture(t);
	f.runner.getSystemPromptFn = () => "FORCED_PROMPT";
	await liveSession(f, undefined, (messages) =>
		messages.map((message) =>
			message.role === "system"
				? { ...message, content: "FORCED_PROMPT" }
				: message,
		),
	);
	await f.session.compact();
	const { messages } = f.calls[0][1];
	assert.equal(messages[0].content, "FORCED_PROMPT");
	assert.equal(
		messages.filter((message: any) => message.role === "system").length,
		1,
	);
});

test("session effort is kept unless the model can vary it mid-conversation", async (t) => {
	for (const [compat, expected] of [
		[{}, "high"],
		[{ supportsMidConvoEffort: true }, "low"],
	] as const) {
		const f = await fixture(t);
		const selected = { ...model, compat };
		f.runner.getModel = () => selected;
		await liveSession(f, { ...assistant("Checking."), thinkingLevel: "high" });
		await f.session.compact();
		assert.ok(isLive(f.calls[0]));
		assert.equal(f.calls[0][2].reasoning, expected);
	}
});

test("the kept checkpoint is the model's text, not the instruction", async (t) => {
	const f = await fixture(t);
	await liveSession(f);
	f.complete(() => response(checkpoint("LIVE_FINDING")));
	const { summary } = await f.session.compact();
	assert.match(summary, /LIVE_FINDING/);
	assert.doesNotMatch(summary, /comes from the harness/);
});
