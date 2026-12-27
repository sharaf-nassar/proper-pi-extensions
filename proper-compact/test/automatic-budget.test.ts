import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, saveConfig } from "../compact.ts";
import {
	addTool,
	checkpoint,
	fixture,
	model,
	response,
	transcriptOf,
	user,
} from "./fixture.ts";

// @lat: [[proper-compact/tests#Automatic budgets]]
for (const [contextWindow, results] of [
	[1_000_000, 300],
	[272_000, 200],
	[32_768, 60],
] as const) {
	for (const mode of ["compaction", "branch"] as const) {
		test(`one bounded request holds a full ${contextWindow}-token session (${mode})`, async (t) => {
			const f = await fixture(t);
			const selected = { ...model, id: "claude-fixture", contextWindow };
			f.runner.getModel = () => selected;
			f.session.agent.state.model = selected;
			f.manager.appendMessage(user("Fix it."));
			for (let i = 0; i < results; i++)
				addTool(
					f.manager,
					`${i}`,
					`${"log line\n".repeat(1500)}FAILURE_${i}_`,
					true,
				);
			if (mode === "compaction")
				f.manager.appendMessage(user("Retained request. ".repeat(40)));
			const summary =
				mode === "compaction"
					? await f.session.compact("KEEP_FOCUS")
					: (
							await f.runner.emit({
								type: "session_before_tree",
								preparation: {
									targetId: "target",
									oldLeafId: f.manager.getLeafId(),
									commonAncestorId: null,
									entriesToSummarize: f.manager.getBranch(),
									userWantsSummary: true,
									customInstructions: "KEEP_FOCUS",
								},
								signal: new AbortController().signal,
							})
						)?.summary;
			assert.match(summary?.summary ?? "", /## Goal/);
			assert.equal(f.calls.length, 1);
			const [, request, options] = f.calls[0];
			const prompt = request.messages[1].content;
			assert.match(prompt, /KEEP_FOCUS/);
			// Two bytes per token is the densest measured Claude transcript.
			assert.ok(
				Buffer.byteLength(prompt) / 2 + options.maxTokens < contextWindow,
			);
			const transcript = transcriptOf(f.calls[0]);
			assert.ok(transcript.includes(`FAILURE_${results - 1}_`));
			if (contextWindow > 32_768) assert.ok(transcript.includes("FAILURE_0_"));
			assert.equal(f.fallbacks(), 0);
			assert.deepEqual(f.errors, []);
			assert.equal(selected.maxTokens, model.maxTokens);
		});
	}
}

test("explicit limits override the automatic ones", async (t) => {
	const f = await fixture(t);
	await saveConfig(f.configPath, {
		...DEFAULTS,
		maxInputTokens: 6000,
		maxOutputTokens: 2048,
	});
	f.populate("x".repeat(100_000));
	await f.session.compact();
	assert.equal(f.calls[0][2].maxTokens, 2048);
	assert.ok(f.calls[0][1].messages[1].content.length < 18_000);
});

test("reasoning output does not count against the checkpoint size limit", async (t) => {
	const f = await fixture(t);
	f.populate();
	f.complete(() => {
		const result = response();
		result.content.unshift({
			type: "thinking",
			thinking: "PRIVATE_REASONING".repeat(4000),
		});
		return result;
	});
	const result = await f.session.compact();
	assert.match(result.summary, /## Goal/);
	assert.doesNotMatch(result.summary, /PRIVATE_REASONING/);
	f.populate();
	f.complete(() => response(checkpoint("x".repeat(5000))));
	assert.equal((await f.session.compact()).summary, "STOCK FALLBACK");
	assert.ok(f.notices.some((notice) => notice.includes("over budget")));
});
