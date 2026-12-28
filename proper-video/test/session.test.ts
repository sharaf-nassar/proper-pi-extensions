import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, parseConfig } from "../payload.ts";
import { resolvePayloadModel } from "../video.ts";
import {
	createVideoSession,
	makeEbmlContainer,
	makeSyntheticMp4,
} from "./fixture.ts";

// @lat: [[proper-video/tests#Live sessions and run lifecycle]]
test("live AgentSession covers MP4/WebM injection, settle eviction, multi-clip budgets, steering, virtual routes, error revocation, diagnostics redaction, and reload", async (t) => {
	const scratchDir = (await createVideoSession(t)).dir;
	const sessionJsonl = join(scratchDir, "persisted.jsonl");
	let capturedDownstream: unknown;
	let capturedUnmodifiedBeforeVideo: unknown;
	const upstreamRawObserver: ExtensionFactory = (pi) => {
		pi.on("before_provider_request", (event) => {
			capturedUnmodifiedBeforeVideo = event.payload;
		});
	};
	const downstreamCompactObserver: ExtensionFactory = (pi) => {
		pi.on("before_provider_request", (event) => {
			capturedDownstream = event.payload;
		});
	};

	// Double-load (`twice: true`): Pi keeps the first read_video, and the second copy must stay inert.
	const h1 = await createVideoSession(t, {
		sessionFile: sessionJsonl,
		twice: true,
		before: [upstreamRawObserver],
		after: [downstreamCompactObserver],
	});

	const clipBytes = makeSyntheticMp4({ durationSeconds: 4, mdatBytes: 96 });
	const clipBase64 = clipBytes.toString("base64");
	const webmBytes = makeEbmlContainer("webm");
	const webmBase64 = webmBytes.toString("base64");
	await writeFile(join(h1.dir, "demo.mp4"), clipBytes);
	await writeFile(join(h1.dir, "webmclip.webm"), webmBytes);
	await writeFile(join(h1.dir, "helper.ts"), "export const answer = 42;\n");

	// Turn 1: blocked `read` on demo.MP4, allowed `read` on helper.ts, `read_video` on MP4 & WebM, plus mid-run steering!
	h1.enqueue(
		{
			kind: "tool",
			id: "call_bad_read",
			name: "read",
			args: { path: "demo.MP4" },
		},
		{
			kind: "tool",
			id: "call_ts_read",
			name: "read",
			args: { path: "helper.ts" },
		},
		{
			kind: "tool",
			id: "call_rv_1",
			name: "read_video",
			args: { path: "demo.mp4" },
			beforeRespond: async () => {
				// Queue a mid-run steering prompt while the run is active: video must stay attached!
				await h1.session.steer("Focus on the end of the clip");
			},
		},
		{
			kind: "tool",
			id: "call_rv_webm",
			name: "read_video",
			args: { path: "webmclip.webm" },
		},
		{ kind: "text", text: "Saw both clips after steering" },
	);
	await h1.session.prompt("Check demo.mp4, webmclip.webm, and helper.ts");

	assert.equal(h1.wireRequests.length, 5);

	const req2Steps = h1.wireRequests[1]?.body.input as Array<
		Record<string, unknown>
	>;
	const blockedStep = req2Steps.find((s) => s.call_id === "call_bad_read");
	assert.equal(blockedStep?.is_error, true);
	assert.match(String(blockedStep?.result), /Call read_video instead/u);

	const req3Steps = h1.wireRequests[2]?.body.input as Array<
		Record<string, unknown>
	>;
	const tsStep = req3Steps.find((s) => s.call_id === "call_ts_read");
	assert.notEqual(tsStep?.is_error, true);
	assert.match(String(tsStep?.result), /answer = 42/u);

	// Request 5 (after steering AND both MP4 + WebM staged) must carry BOTH native video blocks!
	const req5Steps = h1.wireRequests[4]?.body.input as Array<
		Record<string, unknown>
	>;
	const mp4Step = req5Steps.find((s) => s.call_id === "call_rv_1");
	const webmStep = req5Steps.find((s) => s.call_id === "call_rv_webm");
	assert.ok(Array.isArray(mp4Step?.result));
	assert.ok(Array.isArray(webmStep?.result));
	assert.deepEqual(
		(mp4Step.result as Array<Record<string, unknown>>).find(
			(p) => p.type === "video",
		),
		{ type: "video", mime_type: "video/mp4", data: clipBase64 },
	);
	assert.deepEqual(
		(webmStep.result as Array<Record<string, unknown>>).find(
			(p) => p.type === "video",
		),
		{ type: "video", mime_type: "video/webm", data: webmBase64 },
	);
	assert.ok(JSON.stringify(capturedDownstream).includes(clipBase64));

	// Idle cache warming is suppressed right after a video-bearing run settles
	const warmAfterVideo =
		await h1.session.extensionRunner.emitCacheWarmingDecision({
			type: "cache_warming_decision",
			warmCost: 0.01,
			missCost: 0.1,
			continuationProbability: 0.8,
			action: "warm",
		});
	assert.equal(warmAfterVideo, "stop");

	// Directly verify `agent_settled` already cleared the store BEFORE any new user prompt runs!
	const replayRightAfterSettle =
		await h1.session.extensionRunner.emitBeforeProviderRequest(
			capturedUnmodifiedBeforeVideo,
		);
	assert.ok(!JSON.stringify(replayRightAfterSettle).includes(clipBase64));

	// After `session.reload()` the extension still works, and Turn 2 sends zero video bytes
	await h1.session.reload();
	h1.enqueue({ kind: "text", text: "Follow-up reply after reload" });
	await h1.session.prompt("Summarize what we found");

	const postReloadRaw = JSON.stringify(h1.wireRequests.at(-1)?.body);
	assert.ok(!postReloadRaw.includes(clipBase64));
	assert.ok(!postReloadRaw.includes(webmBase64));

	const persistedJsonl = await readFile(sessionJsonl, "utf8");
	assert.ok(!persistedJsonl.includes(clipBase64));
	assert.ok(!persistedJsonl.includes(webmBase64));

	// 2. Multi-clip token budgeting in one run: Clip A's tokens are reported in usage, so Clip B is NOT double-counted!
	const hBudget = await createVideoSession(t);
	// Gemini contextWindow in fixture is 100,000, reserve 16,384 -> ceiling 83,616.
	// Clip A: 600s -> 45,000 est tokens. Provider reports 50,000 inputTokens (which includes Clip A!).
	// Clip B: 300s -> 22,500 est tokens. Available = 100,000 - 16,384 - 50,000 - 0 = 33,616 >= 22,500 -> MUST SUCCEED!
	await writeFile(
		join(hBudget.dir, "clipA.mp4"),
		makeSyntheticMp4({ durationSeconds: 600 }),
	);
	await writeFile(
		join(hBudget.dir, "clipB.mp4"),
		makeSyntheticMp4({ durationSeconds: 300 }),
	);
	hBudget.enqueue(
		{
			kind: "tool",
			id: "call_clip_a",
			name: "read_video",
			args: { path: "clipA.mp4" },
			inputTokens: 5_000,
		},
		{
			kind: "tool",
			id: "call_clip_b",
			name: "read_video",
			args: { path: "clipB.mp4" },
			inputTokens: 50_000,
		},
		{ kind: "text", text: "Both clips fit within the 100k window" },
	);
	await hBudget.session.prompt("Watch clipA.mp4 then clipB.mp4");
	const budgetFinalSteps = hBudget.wireRequests.at(-1)?.body.input as Array<
		Record<string, unknown>
	>;
	const clipBStep = budgetFinalSteps.find((s) => s.call_id === "call_clip_b");
	assert.notEqual(clipBStep?.is_error, true);
	assert.ok(Array.isArray(clipBStep?.result));

	// 3. Mid-run model switch (Gemini -> Claude after staging) skips injection with warning & unmatched direct tool call uses ctx.model
	const midTurnSwitcher: ExtensionFactory = (pi) => {
		pi.on("tool_result", async (ev) => {
			if (ev.toolName === "read_video") {
				await hSwitch2.session.setModel(
					hSwitch2.getModel("cliproxyapi", "claude-opus-5-6"),
				);
			}
		});
	};
	const hSwitch2 = await createVideoSession(t, { after: [midTurnSwitcher] });
	await writeFile(join(hSwitch2.dir, "switch.mp4"), clipBytes);
	hSwitch2.enqueue(
		{
			kind: "tool",
			id: "call_mid_switch",
			name: "read_video",
			args: { path: "switch.mp4" },
		},
		{ kind: "text", text: "Claude got no video bytes" },
	);
	await hSwitch2.session.prompt("Read switch.mp4 then switch to Claude");
	assert.equal(hSwitch2.wireRequests[1]?.provider, "cliproxyapi");
	assert.ok(
		!JSON.stringify(hSwitch2.wireRequests[1]?.body).includes(clipBase64),
	);
	assert.ok(
		hSwitch2.notices.some((n) =>
			n.message.includes("does not accept native video"),
		),
	);

	// Now on Claude after an earlier Gemini assistant exists on the branch: a direct tool call with an unmatched ID
	// must evaluate concrete `ctx.model` (Claude -> omitted), NOT inherit the earlier Gemini assistant!
	const readVideoDef = hSwitch2.session.agent.state.tools.find(
		(tool) => tool.name === "read_video",
	);
	assert.ok(readVideoDef);
	const unmatchedDirect = await readVideoDef.execute(
		"unmatched_direct_call_id",
		{ path: "switch.mp4" },
		undefined,
		undefined,
	);
	assert.match(
		JSON.stringify(unmatchedDirect.content),
		/claude-opus-5-6 does not support native video input/u,
	);

	// 4. Virtual model (`api: "pi-virtual"`) routing: valid Gemini route succeeds; ambiguous shared ID across direct OpenAI fails closed!
	const hVirtual = await createVideoSession(t, {
		registerOpenAiDuplicateModel: "glm-5.3-flash",
		config: {
			rules: [{ models: ["cliproxyapi/glm-5.3-flash"], allow: true }],
		},
	});
	await writeFile(join(hVirtual.dir, "virt.mp4"), clipBytes);
	hVirtual.modelRuntime.registerVirtualModel({
		provider: "router-test",
		id: "auto",
		name: "Test Virtual Router",
		thinkingLevels: ["low"],
		input: ["text", "image"],
		contextWindow: 100_000,
		maxTokens: 16_384,
		route: async () => ({
			model: hVirtual.getModel("google-ai-ultra", "gemini-4-carbon"),
			thinkingLevel: "low",
		}),
	});
	const virtualModel = hVirtual.modelRuntime.getModel("router-test", "auto");
	assert.ok(virtualModel);
	assert.equal(virtualModel.api, "pi-virtual");
	await hVirtual.session.setModel(virtualModel);

	// 4a. Virtual route to unique `gemini-4-carbon` injects native video!
	hVirtual.enqueue(
		{
			kind: "tool",
			id: "call_virt_gem",
			name: "read_video",
			args: { path: "virt.mp4" },
		},
		{ kind: "text", text: "Virtual Gemini received video" },
	);
	await hVirtual.session.prompt("Inspect virt.mp4 via virtual Gemini");
	assert.ok(
		JSON.stringify(hVirtual.wireRequests.at(-1)?.body).includes(clipBase64),
	);

	// 4b. Virtual route stages on CLIProxyAPI `glm-5.3-flash`, then continuation routes to direct OpenAI `glm-5.3-flash`
	// sharing the same bare model ID -> MUST FAIL CLOSED with zero video bytes sent to OpenAI!
	const hAmb = await createVideoSession(t, {
		registerOpenAiDuplicateModel: "glm-5.3-flash",
		config: {
			rules: [{ models: ["cliproxyapi/glm-5.3-flash"], allow: true }],
		},
	});
	await writeFile(join(hAmb.dir, "amb.mp4"), clipBytes);
	let ambStep = 0;
	hAmb.modelRuntime.registerVirtualModel({
		provider: "router-amb",
		id: "auto",
		name: "Ambiguous Virtual Router",
		thinkingLevels: ["off"],
		input: ["text", "image"],
		contextWindow: 200_000,
		maxTokens: 16_384,
		route: async () => {
			ambStep++;
			return {
				model:
					ambStep === 1
						? hAmb.getModel("cliproxyapi", "glm-5.3-flash")
						: hAmb.getModel("openai", "glm-5.3-flash"),
				thinkingLevel: "off",
			};
		},
	});
	const ambVirtual = hAmb.modelRuntime.getModel("router-amb", "auto");
	assert.ok(ambVirtual);
	await hAmb.session.setModel(ambVirtual);
	hAmb.enqueue(
		{
			kind: "tool",
			id: "call_amb_1",
			name: "read_video",
			args: { path: "amb.mp4" },
		},
		{ kind: "text", text: "OpenAI continuation received no video" },
	);
	await hAmb.session.prompt("Attempt ambiguous continuation");
	const openAiReq = hAmb.wireRequests.find((r) => r.provider === "openai");
	assert.ok(openAiReq);
	assert.ok(!JSON.stringify(openAiReq.body).includes(clipBase64));

	// 5. CLIProxyAPI Responses: `tool_result` error revocation + `diagnostics`-only base64 redaction in disk JSONL
	const vetoExtension: ExtensionFactory = (pi) => {
		let vetoNext = false;
		pi.on("before_agent_start", (ev) => {
			if (ev.messageType === "user" && ev.prompt.includes("VETO_THIS")) {
				vetoNext = true;
			}
		});
		pi.on("tool_result", (ev) => {
			if (vetoNext && ev.toolName === "read_video") {
				vetoNext = false;
				return { isError: true };
			}
			return;
		});
	};
	const proxyJsonl = join(h1.dir, "proxy.jsonl");
	const h2 = await createVideoSession(t, {
		model: { provider: "cliproxyapi", id: "glm-5.3-flash" },
		sessionFile: proxyJsonl,
		after: [vetoExtension],
	});
	await writeFile(join(h2.dir, "ui.mp4"), clipBytes);

	// 5a. Vetoed tool_result (`isError: true`) revokes staged clip so Responses sends NO `input_video`!
	h2.enqueue(
		{
			kind: "tool",
			id: "call_vetoed",
			name: "read_video",
			args: { path: "ui.mp4" },
		},
		{ kind: "text", text: "Vetoed clip was not uploaded" },
	);
	await h2.session.prompt("VETO_THIS ui.mp4");
	assert.ok(!JSON.stringify(h2.wireRequests[1]?.body).includes(clipBase64));

	// 5b. Normal CLIProxyAPI Responses injection + diagnostic-only & alphabetized HTTP 400 error redaction in JSONL
	const diagEchoB64 = "R".repeat(300);
	h2.enqueue(
		{
			kind: "tool",
			id: "call_glm_vid",
			name: "read_video",
			args: { path: "ui.mp4" },
		},
		{
			kind: "text",
			text: "GLM inspected the video after WS fallback",
			diagnosticError: `WS failed on data:video/mp4;base64,${diagEchoB64}`,
		},
	);
	await h2.session.prompt("Inspect ui.mp4");
	assert.ok(JSON.stringify(h2.wireRequests[3]?.body).includes(clipBase64));

	const alphaEchoB64 = "M".repeat(300);
	h2.enqueue({
		kind: "http_error",
		status: 400,
		body: JSON.stringify({
			error: {
				message: JSON.stringify({
					data: alphaEchoB64,
					mime_type: "video/mp4",
					type: "video",
				}),
			},
		}),
	});
	await h2.session.prompt("Trigger alphabetized echo error");
	const proxyDisk = await readFile(proxyJsonl, "utf8");
	assert.ok(!proxyDisk.includes(clipBase64));
	assert.ok(!proxyDisk.includes(diagEchoB64));
	assert.ok(!proxyDisk.includes(alphaEchoB64));
	assert.match(proxyDisk, /\[redacted by proper-video\]/u);

	// 6. Tree navigation and a late `enabled: false` both stop injection for the rest of the run
	for (const mode of ["tree", "disable"] as const) {
		const hLate = await createVideoSession(t);
		await writeFile(join(hLate.dir, "late.mp4"), clipBytes);
		await writeFile(join(hLate.dir, "helper.ts"), "export const x = 1;\n");
		hLate.enqueue(
			{
				kind: "tool",
				id: "call_late_vid",
				name: "read_video",
				args: { path: "late.mp4" },
			},
			{
				kind: "tool",
				id: "call_late_read",
				name: "read",
				args: { path: "helper.ts" },
				// Runs while request 2 (which carries the clip) is being answered.
				beforeRespond: async () => {
					if (mode === "tree") {
						await hLate.session.extensionRunner.emit({
							type: "session_tree",
							newLeafId: null,
							oldLeafId: null,
						});
					} else {
						await writeFile(
							hLate.configPath,
							JSON.stringify({ enabled: false }),
						);
					}
				},
			},
			{ kind: "text", text: "No clip on the last request" },
		);
		await hLate.session.prompt("Watch late.mp4 then read helper.ts");
		assert.equal(hLate.wireRequests.length, 3, mode);
		assert.ok(
			JSON.stringify(hLate.wireRequests[1]?.body).includes(clipBase64),
			mode,
		);
		assert.ok(
			!JSON.stringify(hLate.wireRequests[2]?.body).includes(clipBase64),
			mode,
		);
	}

	// 7. Invalid `proper-video.json` STILL blocks plain `read` on `.mp4`, notifies once, and `images.blockImages` blocks staging
	const hBroken = await createVideoSession(t, { config: "{broken" });
	await writeFile(join(hBroken.dir, "raw.mp4"), clipBytes);
	hBroken.enqueue(
		{
			kind: "tool",
			id: "call_read_under_broken_cfg",
			name: "read",
			args: { path: "raw.mp4" },
		},
		{
			kind: "tool",
			id: "call_rv_under_broken_cfg",
			name: "read_video",
			args: { path: "raw.mp4" },
		},
		{ kind: "text", text: "Blocked safely despite invalid config" },
	);
	await hBroken.session.prompt(
		"Try plain read and read_video with broken config",
	);
	const brokenSteps = hBroken.wireRequests[1]?.body.input as Array<
		Record<string, unknown>
	>;
	const blockedUnderBroken = brokenSteps.find(
		(s) => s.call_id === "call_read_under_broken_cfg",
	);
	assert.equal(blockedUnderBroken?.is_error, true);
	assert.match(
		String(blockedUnderBroken?.result),
		/proper-video\.json is invalid/u,
	);
	assert.equal(
		hBroken.notices.filter((n) => n.message.includes("invalid JSON")).length,
		1,
	);

	const hBlocked = await createVideoSession(t, {
		settings: { images: { autoResize: true, blockImages: true } },
	});
	await writeFile(join(hBlocked.dir, "blocked.mp4"), clipBytes);
	hBlocked.enqueue(
		{
			kind: "tool",
			id: "call_blocked_vid",
			name: "read_video",
			args: { path: "blocked.mp4" },
		},
		{ kind: "text", text: "Blocked by settings" },
	);
	await hBlocked.session.prompt("Try reading blocked.mp4");
	assert.ok(
		!JSON.stringify(hBlocked.wireRequests[1]?.body).includes(clipBase64),
	);
	assert.match(
		JSON.stringify(hBlocked.wireRequests[1]?.body),
		/images\.blockImages/u,
	);

	// 8. Request-time route resolution fails closed on its own, without relying on call-id binding
	const proxyGlm = {
		provider: "cliproxyapi",
		api: "cliproxyapi-codex-responses",
		id: "glm-5.3-flash",
		contextWindow: 1_000_000,
	};
	const directGlm = {
		provider: "openai",
		api: "openai-responses",
		id: "glm-5.3-flash",
		contextWindow: 200_000,
	};
	const virtual = { provider: "router", api: "pi-virtual", id: "auto" };
	const responsesPayload = {
		model: "glm-5.3-flash",
		store: false,
		input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
	};
	const ctxWith = (model: object, registry: object[]) =>
		({ model, modelRegistry: { getAll: () => registry } }) as never;

	// Virtual selection, one physical owner of the id: resolves to it.
	assert.deepEqual(
		resolvePayloadModel(
			ctxWith(virtual, [virtual, proxyGlm]),
			responsesPayload,
			DEFAULT_CONFIG,
		),
		proxyGlm,
	);
	// Same id also lives on direct OpenAI Responses: ambiguous, so nothing is authorized.
	assert.equal(
		resolvePayloadModel(
			ctxWith(virtual, [proxyGlm, directGlm]),
			responsesPayload,
			DEFAULT_CONFIG,
		),
		undefined,
	);
	// Even a wildcard allow rule cannot make the ambiguous case pass.
	assert.equal(
		resolvePayloadModel(
			ctxWith(virtual, [proxyGlm, directGlm]),
			responsesPayload,
			parseConfig({ rules: [{ models: ["*"], allow: true }] }),
		),
		undefined,
	);
	// Concrete selection that is not the model of this request: never fall back to history.
	assert.equal(
		resolvePayloadModel(
			ctxWith({ ...proxyGlm, id: "claude-opus-5-6" }, [proxyGlm]),
			responsesPayload,
			DEFAULT_CONFIG,
		),
		undefined,
	);

	// Same model id on google-interactions, agy-bridge, and cliproxyapi-codex-responses:
	// Responses payload resolves to cliproxyapi (not google-interactions, and not poisoned by agy-bridge).
	const googleGemini = {
		provider: "google-ai-ultra",
		api: "google-interactions",
		id: "gemini-4-carbon",
		contextWindow: 1_000_000,
	};
	const bridgeGemini = {
		provider: "antigravity",
		api: "agy-bridge",
		id: "gemini-4-carbon",
		contextWindow: 1_000_000,
	};
	const proxyGemini = {
		provider: "cliproxyapi",
		api: "cliproxyapi-codex-responses",
		id: "gemini-4-carbon",
		contextWindow: 1_000_000,
	};
	const proxyGeminiCfg = parseConfig({
		rules: [{ models: ["cliproxyapi/gemini-*"], allow: true }],
	});
	const geminiResponsesPayload = {
		model: "gemini-4-carbon",
		store: false,
		input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
	};
	const geminiInteractionsPayload = {
		model: "gemini-4-carbon",
		store: false,
		input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
	};
	assert.deepEqual(
		resolvePayloadModel(
			ctxWith(virtual, [googleGemini, bridgeGemini, proxyGemini]),
			geminiResponsesPayload,
			proxyGeminiCfg,
		),
		proxyGemini,
	);
	assert.deepEqual(
		resolvePayloadModel(
			ctxWith(virtual, [googleGemini, bridgeGemini, proxyGemini]),
			geminiInteractionsPayload,
			proxyGeminiCfg,
		),
		googleGemini,
	);
	// A Responses payload never resolves to a google-interactions-only candidate.
	assert.equal(
		resolvePayloadModel(
			ctxWith(virtual, [googleGemini, bridgeGemini]),
			geminiResponsesPayload,
			proxyGeminiCfg,
		),
		undefined,
	);
});
