import assert from "node:assert/strict";
import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, parseConfig, resolveVideoRoute } from "../payload.ts";
import { piWorker, type WorkerRequest } from "../video.ts";
import { createVideoSession, makeSyntheticMp4 } from "./fixture.ts";

const text = (value: unknown) => JSON.stringify(value);

// @lat: [[proper-video/tests#Agent workers]]
test("a model served by an agent bridge is asked in a worker that opens the file itself", async (t) => {
	const helium = {
		provider: "antigravity",
		api: "agy-bridge",
		id: "gemini-helium",
	};
	const claude = { ...helium, id: "claude-sonnet-5-5" };
	assert.equal(resolveVideoRoute(helium, DEFAULT_CONFIG)?.kind, "agent");
	// agy refuses video on its Claude models.
	assert.equal(resolveVideoRoute(claude, DEFAULT_CONFIG), undefined);
	const allowAll = parseConfig({ rules: [{ models: ["*"], allow: true }] });
	assert.equal(resolveVideoRoute(claude, allowAll)?.kind, "agent");
	assert.equal(
		resolveVideoRoute(
			helium,
			parseConfig({ rules: [{ models: ["antigravity/*"], allow: false }] }),
		),
		undefined,
	);

	const requests: WorkerRequest[] = [];
	let fail: string | undefined;
	// The session itself runs on the bridge model, the case a shared process would deadlock on.
	const h = await createVideoSession(t, {
		model: { provider: "antigravity", id: "gemini-helium" },
		worker: async (request) => {
			requests.push(request);
			if (fail) throw new Error(fail);
			return {
				text: "Six colours, one per second.",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
		},
	});
	const clip = makeSyntheticMp4({ durationSeconds: 4 });
	const clipBase64 = clip.toString("base64");
	await writeFile(join(h.dir, "clip.mp4"), clip);
	await writeFile(join(h.dir, "notvideo.mp4"), "plain text, not a container");
	// Sparse: one byte past what agy's read_file plays, without writing 48 MiB.
	await writeFile(join(h.dir, "big.mp4"), clip);
	await truncate(join(h.dir, "big.mp4"), 48 * 1024 * 1024 + 1);
	const lastResult = (index: number) => {
		const messages = (h.wireRequests[index]?.body.messages ?? []) as Array<{
			role: string;
		}>;
		return text(messages.findLast((message) => message.role === "toolResult"));
	};
	const call = (id: string, path: string) => ({
		kind: "tool" as const,
		id,
		name: "read_video",
		args: { path, prompt: "How many colours appear?" },
	});

	h.enqueue(
		call("call_v", "@clip.mp4"),
		call("call_text", "notvideo.mp4"),
		call("call_big", "big.mp4"),
		call("call_missing", "absent.mp4"),
		{ kind: "text", text: "six" },
	);
	await h.session.prompt("How many colours are in clip.mp4?");
	assert.equal(h.wireRequests.length, 5);
	assert.ok(
		String(h.wireRequests[0]?.body.systemPrompt).includes("- read_video:"),
	);

	// One worker ran, for the one file that passed the checks.
	assert.equal(requests.length, 1);
	const request = requests[0] as WorkerRequest;
	assert.equal(request.package, "pi-antigravity-bridge");
	assert.equal(request.model, "antigravity/gemini-helium");
	assert.equal(request.cwd, h.dir);
	assert.equal(
		request.prompt,
		`Video: ${join(h.dir, "clip.mp4")} (clip.mp4 (MP4, ${clip.length} B, ~0:04))\n\nHow many colours appear?`,
	);
	assert.match(request.systemPrompt, /native read_file tool/u);
	assert.match(request.systemPrompt, /FPS up to 24/u);
	assert.match(
		request.systemPrompt,
		/only the most recent video read stays visible/u,
	);
	assert.match(lastResult(1), /"isError":false/u);
	assert.ok(
		lastResult(1).includes("antigravity/gemini-helium watched clip.mp4 (MP4, "),
	);
	assert.ok(lastResult(1).includes("Six colours, one per second."));

	assert.match(lastResult(2), /"isError":true/u);
	assert.match(lastResult(2), /Rejected \\"notvideo\.mp4\\"/u);
	// A file agy would silently omit is refused with the reason and the way out.
	assert.match(lastResult(3), /"isError":true/u);
	assert.match(
		lastResult(3),
		/is 48\.0 MiB, over the 48\.0 MiB that antigravity\/gemini-helium can open/u,
	);
	assert.match(lastResult(3), /then call read_video on the result/u);
	assert.match(lastResult(4), /Video file not found/u);
	// The file is opened by the worker, so no bytes are read into this process's requests.
	assert.ok(!text(h.wireRequests).includes(clipBase64));

	// A worker failure is the tool's error.
	fail = "antigravity/gemini-helium did not answer: quota exhausted";
	h.enqueue(call("call_fail", "clip.mp4"), { kind: "text", text: "failed" });
	await h.session.prompt("Try again");
	assert.match(lastResult(6), /"isError":true/u);
	assert.match(lastResult(6), /did not answer: quota exhausted/u);
	fail = undefined;

	// Claude on the same bridge cannot watch video, so another model is asked for it.
	await h.session.setModel(h.getModel("antigravity", "claude-sonnet-5-5"));
	h.enqueue(call("call_c", "clip.mp4"), { kind: "text", text: "six" });
	await h.session.prompt("And now?");
	assert.equal(requests.length, 3);
	assert.equal(requests[2]?.model, "antigravity/gemini-helium");
});

// @lat: [[proper-video/tests#Video model]]
test("a session model that cannot watch video gets an agent route before a wire route", async (t) => {
	const requests: WorkerRequest[] = [];
	const h = await createVideoSession(t, {
		model: { provider: "cliproxyapi", id: "claude-opus-5-6" },
		worker: async (request) => {
			requests.push(request);
			return { text: "A horse jumps." };
		},
	});
	await writeFile(join(h.dir, "clip.mp4"), makeSyntheticMp4());
	h.enqueue(
		{
			kind: "tool",
			id: "call_1",
			name: "read_video",
			args: { path: "clip.mp4", prompt: "What happens?" },
		},
		{ kind: "text", text: "A horse jumps." },
	);
	await h.session.prompt("What happens in clip.mp4?");
	// Gemini on a wire and GLM are available too; the agent route is preferred.
	assert.deepEqual(
		requests.map((request) => request.model),
		["antigravity/gemini-helium"],
	);
	assert.deepEqual(
		h.wireRequests.map((request) => request.provider),
		["cliproxyapi", "cliproxyapi"],
	);
	assert.ok(text(h.wireRequests[1]?.body).includes("A horse jumps."));
});

// @lat: [[proper-video/tests#Agent workers]]
test("the Pi worker refuses to start when the model's package is not loaded", async () => {
	const pi = { getCommands: () => [], getAllTools: () => [] };
	await assert.rejects(
		piWorker(pi as never)({
			package: "pi-antigravity-bridge",
			model: "antigravity/gemini-helium",
			cwd: process.cwd(),
			systemPrompt: "s",
			prompt: "p",
		}),
		/Cannot find the loaded pi-antigravity-bridge package that provides antigravity\/gemini-helium/u,
	);
});
