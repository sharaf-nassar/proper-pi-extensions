import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createVideoSession,
	makeBox,
	makeEbmlContainer,
	makeFtyp,
	makeMvhdV0,
	makeSyntheticMp4,
} from "./fixture.ts";

type Harness = Awaited<ReturnType<typeof createVideoSession>>;

const SNIPPET = "- read_video:";
const GUIDELINE = "Use read_video for local video files";

const text = (value: unknown) => JSON.stringify(value);

function ask(path: string, prompt: string, id = "call_1") {
	return {
		kind: "tool" as const,
		id,
		name: "read_video",
		args: { path, prompt },
	};
}

/** The request that carried the tool result back to the session model. */
function lastToolOutput(h: Harness): string {
	return text(h.wireRequests.at(-1)?.body);
}

// @lat: [[proper-video/tests#Wire requests]]
test("read_video sends the video and the question to a video model in a side request and returns its answer", async (t) => {
	const sessionJsonl = join(tmpdir(), `proper-video-${process.pid}.jsonl`);
	t.after(() => rm(sessionJsonl, { force: true }));
	// The session runs on Claude, which cannot watch video; the config pins Gemini.
	const h = await createVideoSession(t, {
		model: { provider: "cliproxyapi", id: "claude-opus-5-6" },
		config: { model: "google-ai-ultra/gemini-4-carbon" },
		sessionFile: sessionJsonl,
	});
	const clip = makeSyntheticMp4({ durationSeconds: 4 });
	const clipBase64 = clip.toString("base64");
	await writeFile(join(h.dir, "clip.mp4"), clip);

	h.enqueue(
		ask("@clip.mp4", "What colour is the car?"),
		{ kind: "text", text: "The car is red." },
		{ kind: "text", text: "It is red." },
	);
	await h.session.prompt("What colour is the car in clip.mp4?");
	assert.deepEqual(
		h.wireRequests.map((request) => request.provider),
		["cliproxyapi", "google-ai-ultra", "cliproxyapi"],
	);

	// The session model is told about the tool although it cannot watch video itself.
	assert.ok(text(h.wireRequests[0]?.body).includes(SNIPPET));
	assert.ok(text(h.wireRequests[0]?.body).includes(GUIDELINE));

	// The side request holds one user turn: the question and the video.
	const side = h.wireRequests[1]?.body as {
		model: string;
		input: Array<{ type: string; content: unknown[] }>;
	};
	assert.equal(side.model, "gemini-4-carbon");
	assert.equal(side.input.length, 1);
	assert.deepEqual(side.input[0], {
		type: "user_input",
		content: [
			{ type: "text", text: "What colour is the car?" },
			{ type: "video", mime_type: "video/mp4", data: clipBase64 },
		],
	});
	assert.match(text(side), /answer one question about the attached video/u);

	// The answer comes back as text; the video never enters the session.
	const output = lastToolOutput(h);
	assert.ok(
		output.includes(
			`google-ai-ultra/gemini-4-carbon watched clip.mp4 (MP4, ${clip.length} B, ~0:04) and answered:`,
		),
	);
	assert.ok(output.includes("The car is red."));
	assert.ok(!text(h.wireRequests[0]?.body).includes(clipBase64));
	assert.ok(!output.includes(clipBase64));
	const persisted = await readFile(sessionJsonl, "utf8");
	assert.ok(!persisted.includes(clipBase64));
	assert.ok(persisted.includes("The car is red."));
	// The side request's spend is recorded, since no session message carries it.
	assert.match(persisted, /"kind":"video"/u);
	assert.deepEqual(h.notices, []);

	// Each call is its own request: a second question sends the video again, alone.
	h.enqueue(
		ask("clip.mp4", "Is it moving?", "call_2"),
		{ kind: "text", text: "Yes, to the left." },
		{ kind: "text", text: "It moves left." },
	);
	await h.session.prompt("Is the car moving?");
	const second = h.wireRequests.at(-2)?.body as { input: unknown[] };
	assert.equal(second.input.length, 1);
	assert.ok(text(second).includes("Is it moving?"));
	assert.ok(!text(second).includes("What colour is the car?"));
});

// @lat: [[proper-video/tests#Wire requests]]
test("the Responses wire carries the video as input_video, and each wire keeps its own container rules", async (t) => {
	const h = await createVideoSession(t, {
		model: { provider: "cliproxyapi", id: "claude-opus-5-6" },
		config: { model: "cliproxyapi/glm-5.3-flash", maxFileBytes: 4096 },
	});
	const mov = Buffer.concat([
		makeFtyp("qt  ", ["qt  "]),
		makeBox("moov", makeMvhdV0(1000, 3000)),
		makeBox("mdat", Buffer.alloc(16, 1)),
	]);
	await writeFile(join(h.dir, "clip.mov"), mov);
	await writeFile(join(h.dir, "clip.mkv"), makeEbmlContainer("matroska"));
	await writeFile(
		join(h.dir, "big.mp4"),
		makeSyntheticMp4({ mdatBytes: 8192 }),
	);

	h.enqueue(
		ask("clip.mov", "What happens?"),
		{ kind: "text", text: "A door opens." },
		ask("clip.mkv", "And here?", "call_2"),
		{ kind: "text", text: "A door closes." },
		ask("big.mp4", "And here?", "call_3"),
		{ kind: "text", text: "done" },
	);
	await h.session.prompt("Describe the clips");
	const sides = h.wireRequests.filter(
		(request) => request.body.model === "glm-5.3-flash",
	);
	assert.equal(sides.length, 2);
	const user = (
		(sides[0]?.body.input ?? []) as Array<Record<string, unknown>>
	).at(-1);
	assert.deepEqual(user, {
		role: "user",
		content: [
			{ type: "input_text", text: "What happens?" },
			{
				type: "input_video",
				video_url: `data:video/quicktime;base64,${mov.toString("base64")}`,
			},
		],
	});
	assert.ok(text(sides[1]?.body).includes("data:video/x-matroska;base64,"));
	// Over the configured per-file cap: refused before any request.
	assert.match(lastToolOutput(h), /exceeding the per-file limit of 4\.0 KiB/u);

	// The Interactions wire has no MKV type, so that file is refused there.
	const google = await createVideoSession(t, {
		config: { model: "google-ai-ultra/gemini-4-carbon" },
	});
	await writeFile(join(google.dir, "clip.mkv"), makeEbmlContainer("matroska"));
	google.enqueue(ask("clip.mkv", "What happens?"), {
		kind: "text",
		text: "done",
	});
	await google.session.prompt("Describe clip.mkv");
	assert.equal(google.wireRequests.length, 2);
	assert.match(
		lastToolOutput(google),
		/not supported on the google-interactions wire route/u,
	);
});

// @lat: [[proper-video/tests#Video model]]
test("without a configured model the session's own model watches when it can, and a bad choice is explained", async (t) => {
	// Gemini on the Interactions wire is the session model: it is asked in a side request.
	const own = await createVideoSession(t);
	await writeFile(join(own.dir, "clip.mp4"), makeSyntheticMp4());
	own.enqueue(
		ask("clip.mp4", "What is shown?"),
		{ kind: "text", text: "A cat." },
		{ kind: "text", text: "A cat." },
	);
	await own.session.prompt("What is in clip.mp4?");
	assert.deepEqual(
		own.wireRequests.map((request) => request.provider),
		["google-ai-ultra", "google-ai-ultra", "google-ai-ultra"],
	);
	assert.equal(
		((own.wireRequests[1]?.body.input ?? []) as unknown[]).length,
		1,
	);
	assert.ok(lastToolOutput(own).includes("A cat."));

	for (const [model, reason] of [
		[
			"nowhere/none",
			/names the video model nowhere\/none, which Pi does not have/u,
		],
		[
			"cliproxyapi/claude-opus-5-6",
			/names the video model cliproxyapi\/claude-opus-5-6, which proper-video cannot show a video to/u,
		],
	] as const) {
		const h = await createVideoSession(t, { config: { model } });
		await writeFile(join(h.dir, "clip.mp4"), makeSyntheticMp4());
		h.enqueue(ask("clip.mp4", "What is shown?"), { kind: "text", text: "x" });
		await h.session.prompt("What is in clip.mp4?");
		assert.equal(h.wireRequests.length, 2);
		assert.match(lastToolOutput(h), reason);
		// A tool that can only refuse is not advertised.
		assert.ok(!text(h.wireRequests[0]?.body).includes(SNIPPET));
		assert.ok(!text(h.wireRequests[1]?.body).includes(GUIDELINE));
	}
});

// @lat: [[proper-video/tests#Guards]]
test("failures are reported without video bytes, and read, disabled, invalid and blocked states each say what applies", async (t) => {
	const clip = makeSyntheticMp4({ durationSeconds: 4 });
	const clipBase64 = clip.toString("base64");

	// 1. A provider error that echoes the payload is redacted before it reaches the session.
	const h = await createVideoSession(t);
	await writeFile(join(h.dir, "clip.mp4"), clip);
	await writeFile(join(h.dir, "notes.ts"), "export const a = 1;\n");
	h.enqueue(
		ask("clip.mp4", "What is shown?"),
		{
			kind: "http_error",
			status: 400,
			body: JSON.stringify({
				error: {
					message: `bad part data:video/mp4;base64,${clipBase64} rejected`,
				},
			}),
		},
		{ kind: "tool", id: "call_r", name: "read", args: { path: "clip.MP4" } },
		{ kind: "tool", id: "call_ts", name: "read", args: { path: "notes.ts" } },
		ask("absent.mp4", "What is shown?", "call_missing"),
		{ kind: "text", text: "done" },
	);
	await h.session.prompt("What is in clip.mp4?");
	const afterError = text(h.wireRequests[2]?.body);
	assert.match(afterError, /google-ai-ultra\/gemini-4-carbon did not answer/u);
	assert.ok(!afterError.includes(clipBase64));
	// 2. Plain read on a video is sent to read_video; TypeScript files are left alone.
	assert.match(
		text(h.wireRequests[3]?.body),
		/cannot be read as text with read\. Call read_video with a prompt instead/u,
	);
	assert.ok(text(h.wireRequests[4]?.body).includes("export const a = 1;"));
	assert.match(lastToolOutput(h), /Video file not found/u);

	// 3. Disabled: the tool says so, the prompt drops its lines, and read is not guarded.
	const off = await createVideoSession(t, { config: { enabled: false } });
	await writeFile(join(off.dir, "clip.mp4"), clip);
	off.enqueue(ask("clip.mp4", "What is shown?"), { kind: "text", text: "x" });
	await off.session.prompt("What is in clip.mp4?");
	assert.equal(off.wireRequests.length, 2);
	assert.ok(!text(off.wireRequests[0]?.body).includes(SNIPPET));
	assert.match(
		lastToolOutput(off),
		/Video not read: proper-video is disabled/u,
	);

	// 4. Invalid configuration: one notice, a refusal, and read stays guarded.
	const broken = await createVideoSession(t, { config: "{ nope" });
	await writeFile(join(broken.dir, "clip.mp4"), clip);
	broken.enqueue(
		ask("clip.mp4", "What is shown?"),
		{ kind: "tool", id: "call_r", name: "read", args: { path: "clip.mp4" } },
		{ kind: "text", text: "x" },
	);
	await broken.session.prompt("What is in clip.mp4?");
	assert.match(
		text(broken.wireRequests[1]?.body),
		/Video not read: proper-video\.json is invalid/u,
	);
	assert.match(lastToolOutput(broken), /Proper-video\.json is invalid\./u);
	assert.equal(
		broken.notices.filter((n) => n.message.includes("invalid JSON")).length,
		1,
	);

	// 5. Blocked media: nothing is sent to any video model.
	const blocked = await createVideoSession(t, {
		settings: { images: { autoResize: true, blockImages: true } },
	});
	await writeFile(join(blocked.dir, "clip.mp4"), clip);
	blocked.enqueue(
		ask("clip.mp4", "What is shown?"),
		{ kind: "tool", id: "call_r", name: "read", args: { path: "clip.mp4" } },
		{ kind: "text", text: "x" },
	);
	await blocked.session.prompt("What is in clip.mp4?");
	assert.equal(blocked.wireRequests.length, 3);
	assert.ok(!text(blocked.wireRequests[0]?.body).includes(SNIPPET));
	assert.match(text(blocked.wireRequests[1]?.body), /images\.blockImages/u);
	assert.match(lastToolOutput(blocked), /images\.blockImages/u);
	assert.ok(!text(blocked.wireRequests).includes(clipBase64));
});
