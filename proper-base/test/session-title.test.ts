import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import {
	convertToLlm,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { buildSystemPrompt } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
import properBase from "./base-only-fixture.ts";

type Handler = (...args: any[]) => any;

async function createFixture(options?: {
	name?: string;
	priorAssistant?: boolean;
}) {
	const cwd = await mkdtemp(join(tmpdir(), "proper-base-session-title-"));
	const handlers = new Map<string, Handler>();
	let transformer:
		| ((
				markdown: string,
				context: { messageType: string; isStreaming: boolean },
		  ) => string)
		| undefined;
	let sessionName = options?.name;
	const manager = SessionManager.inMemory(cwd);
	if (options?.priorAssistant) manager.appendMessage(answer("Prior answer"));
	const pi = {
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		registerCommand() {},
		registerMarkdownTransformer(callback: typeof transformer) {
			transformer = callback;
		},
		getCommands: () => [],
		getSessionName: () => sessionName,
		setSessionName(name: string) {
			sessionName = name;
		},
	} as unknown as Parameters<typeof properBase>[0];
	properBase(pi);

	const ctx = {
		cwd,
		sessionManager: manager,
		ui: {
			addAutocompleteProvider() {},
			getEditorComponent: () => undefined,
			setEditorComponent() {},
			onTerminalInput() {
				return () => {};
			},
			setEditorText() {},
		},
	};

	await handlers.get("session_start")?.({}, ctx);
	return {
		cleanup: () => rm(cwd, { recursive: true, force: true }),
		ctx,
		handlers,
		getName: () => sessionName,
		getTransformer: () => transformer,
	};
}

function answer(text: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "openai",
		api: "openai-responses",
		model: "gpt-6.3-astra",
		content: [{ type: "text", text }],
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

// @lat: [[lat.md/proper-base/tests#Verification#Session-title fixture]]
test("naming preserves the complete first Responses input on replay", async (t) => {
	const fixture = await createFixture();
	t.after(fixture.cleanup);
	const manager = fixture.ctx.sessionManager;
	const runtime = await ModelRuntime.create({
		refreshOnCreate: false,
		modelsPath: null,
	});
	const model = runtime.getModel("openai", "gpt-6.3-astra");
	assert.ok(model);
	const before = fixture.handlers.get("before_agent_start");
	assert.ok(before);
	const request = async (prompt: string) => {
		const systemPromptOptions = { sections: {}, cwd: fixture.ctx.cwd };
		const result = await before({ systemPromptOptions }, fixture.ctx);
		manager.appendMessage({
			role: "user",
			content: prompt,
			timestamp: Date.now(),
		});
		if (result?.message) {
			const { customType, content, display } = result.message;
			assert.equal(display, false);
			manager.appendCustomMessageEntry(customType, content, display);
		}
		return convertResponsesMessages(
			model,
			normalizeContext({
				systemPrompt: buildSystemPrompt(systemPromptOptions),
				messages: convertToLlm(manager.buildSessionProjection().messages),
			}),
			new Set(["openai"]),
		);
	};
	const first = await request("Fix the terminal");
	const message = answer("Done.\n<session_title>Fix terminal</session_title>");
	await fixture.handlers.get("message_end")?.({ message }, fixture.ctx);
	manager.appendMessage(message);
	const next = await request("Continue");
	assert.deepEqual(next.slice(0, first.length), first);
	assert.doesNotMatch(JSON.stringify(first[0]), /session_title/);
	assert.match(JSON.stringify(first.slice(1)), /session_title/);
	assert.equal(next.length, first.length + 2);
});

test("first response names a fresh session and hides the title marker", async () => {
	const fixture = await createFixture();
	try {
		const beforeAgentStart = fixture.handlers.get("before_agent_start");
		const messageEnd = fixture.handlers.get("message_end");
		const transformer = fixture.getTransformer();
		assert.ok(beforeAgentStart);
		assert.ok(messageEnd);
		assert.ok(transformer);

		const systemPromptOptions = { sections: {}, forceSystemPrompt: "Custom" };
		const { message } = await beforeAgentStart(
			{ systemPromptOptions },
			fixture.ctx,
		);
		assert.doesNotMatch(systemPromptOptions.forceSystemPrompt, /session_title/);
		assert.match(message.content, /<session_title>/);

		const markdown =
			"Implemented it.\n<session_title>Fix\x1b terminal\x07 tab title</session_title>";
		assert.equal(
			transformer(markdown, {
				messageType: "assistant",
				isStreaming: false,
			}),
			"Implemented it.",
		);

		await messageEnd({ message: answer(markdown) }, fixture.ctx);
		assert.equal(fixture.getName(), "Fix terminal tab title");
		assert.equal(
			await beforeAgentStart(
				{ systemPromptOptions: { sections: {} } },
				fixture.ctx,
			),
			undefined,
		);
	} finally {
		await fixture.cleanup();
	}
});

test("an aborted response leaves automatic naming for the retry", async () => {
	const fixture = await createFixture();
	try {
		const beforeAgentStart = fixture.handlers.get("before_agent_start");
		const messageEnd = fixture.handlers.get("message_end");
		assert.ok(beforeAgentStart);
		assert.ok(messageEnd);

		const start = () =>
			beforeAgentStart({ systemPromptOptions: { sections: {} } }, fixture.ctx);
		const { message } = await start();
		const manager = fixture.ctx.sessionManager;
		manager.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
		);
		const aborted = answer("<session_title>Incomplete title</session_title>");
		aborted.stopReason = "aborted";
		await messageEnd({ message: aborted }, fixture.ctx);
		assert.equal(fixture.getName(), undefined);
		assert.equal(await start(), undefined);
		manager.resetLeaf();
		assert.deepEqual((await start()).message, message);
	} finally {
		await fixture.cleanup();
	}
});

test("a completed response without metadata ends automatic naming", async () => {
	const fixture = await createFixture();
	try {
		const beforeAgentStart = fixture.handlers.get("before_agent_start");
		const messageEnd = fixture.handlers.get("message_end");
		assert.ok(beforeAgentStart);
		assert.ok(messageEnd);

		await messageEnd(
			{ message: answer("Completed without metadata.") },
			fixture.ctx,
		);
		assert.equal(
			await beforeAgentStart(
				{ systemPromptOptions: { sections: {} } },
				fixture.ctx,
			),
			undefined,
		);
	} finally {
		await fixture.cleanup();
	}
});

test("automatic naming leaves explicit and established sessions alone", async () => {
	for (const options of [{ name: "Manual name" }, { priorAssistant: true }]) {
		const fixture = await createFixture(options);
		try {
			const beforeAgentStart = fixture.handlers.get("before_agent_start");
			const messageEnd = fixture.handlers.get("message_end");
			assert.ok(beforeAgentStart);
			assert.ok(messageEnd);
			assert.equal(
				await beforeAgentStart(
					{ systemPromptOptions: { sections: {} } },
					fixture.ctx,
				),
				undefined,
			);
			await messageEnd(
				{ message: answer("<session_title>Replacement</session_title>") },
				fixture.ctx,
			);
			assert.equal(fixture.getName(), options.name);
		} finally {
			await fixture.cleanup();
		}
	}
});
