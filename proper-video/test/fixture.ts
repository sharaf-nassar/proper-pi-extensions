import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import {
	type Api,
	appendAssistantMessageDiagnostic,
	createAssistantMessageDiagnostic,
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	InMemoryCredentialStore,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { streamSimple as streamGoogleInteractions } from "@earendil-works/pi-ai/api/google-interactions";
import { streamSimple as streamCodexResponses } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { streamSimple as streamOpenAIResponses } from "@earendil-works/pi-ai/api/openai-responses";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { CONFIG_FILE } from "../payload.ts";
import properVideo from "../video.ts";

type FixtureSettings = NonNullable<
	Parameters<typeof SettingsManager.inMemory>[0]
>;

export function makeBox(type: string, payload: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(8 + payload.length, 0);
	header.write(type, 4, 4, "latin1");
	return Buffer.concat([header, payload]);
}

export function makeBox64(type: string, payload: Buffer): Buffer {
	const header = Buffer.alloc(16);
	header.writeUInt32BE(1, 0);
	header.write(type, 4, 4, "latin1");
	header.writeBigUInt64BE(BigInt(16 + payload.length), 8);
	return Buffer.concat([header, payload]);
}

export function makeFtyp(
	majorBrand: string,
	compatibleBrands: string[] = ["isom", "mp42"],
): Buffer {
	const body = Buffer.alloc(8 + compatibleBrands.length * 4);
	body.write(majorBrand.padEnd(4, " ").slice(0, 4), 0, 4, "latin1");
	body.writeUInt32BE(0, 4);
	for (let i = 0; i < compatibleBrands.length; i++) {
		const brand = compatibleBrands[i] ?? "isom";
		body.write(brand.padEnd(4, " ").slice(0, 4), 8 + i * 4, 4, "latin1");
	}
	return makeBox("ftyp", body);
}

export function makeMvhdV0(timescale: number, duration: number): Buffer {
	const payload = Buffer.alloc(100);
	payload[0] = 0;
	payload.writeUInt32BE(timescale, 12);
	payload.writeUInt32BE(duration, 16);
	return makeBox("mvhd", payload);
}

export function makeMvhdV1(timescale: number, duration: bigint): Buffer {
	const payload = Buffer.alloc(112);
	payload[0] = 1;
	payload.writeUInt32BE(timescale, 20);
	payload.writeBigUInt64BE(duration, 24);
	return makeBox("mvhd", payload);
}

export function makeSyntheticMp4(options?: {
	durationSeconds?: number;
	timescale?: number;
	mdatBytes?: number;
	moovAfterMdat?: boolean;
	version?: 0 | 1;
	majorBrand?: string;
}): Buffer {
	const timescale = options?.timescale ?? 1000;
	const durationUnits = Math.round((options?.durationSeconds ?? 6) * timescale);
	const ftyp = makeFtyp(options?.majorBrand ?? "isom", ["isom", "mp42"]);
	const mvhd =
		options?.version === 1
			? makeMvhdV1(timescale, BigInt(durationUnits))
			: makeMvhdV0(timescale, durationUnits);
	const moov = makeBox("moov", mvhd);
	const mdat = makeBox("mdat", Buffer.alloc(options?.mdatBytes ?? 32, 0x11));
	return options?.moovAfterMdat
		? Buffer.concat([ftyp, mdat, moov])
		: Buffer.concat([ftyp, moov, mdat]);
}

export function makeEbmlContainer(docType: string, trailingNulls = 0): Buffer {
	const docBytes = Buffer.concat([
		Buffer.from(docType, "latin1"),
		Buffer.alloc(trailingNulls, 0),
	]);
	const docElement = Buffer.concat([
		Buffer.from([0x42, 0x82, 0x80 | docBytes.length]),
		docBytes,
	]);
	return Buffer.concat([
		Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docElement.length]),
		docElement,
		Buffer.from([0x18, 0x53, 0x80, 0x67, 0x84, 0, 0, 0, 0]),
	]);
}

export type MockTurnAction =
	| {
			kind: "tool";
			id?: string;
			name: string;
			args: Record<string, unknown>;
			inputTokens?: number;
			beforeRespond?: () => Promise<void> | void;
	  }
	| {
			kind: "text";
			text: string;
			inputTokens?: number;
			diagnosticError?: string;
			beforeRespond?: () => Promise<void> | void;
	  }
	| {
			kind: "http_error";
			status: number;
			body: string;
			beforeRespond?: () => Promise<void> | void;
	  };

function buildInteractionsSse(
	action: Exclude<MockTurnAction, { kind: "http_error" }>,
): string {
	const events: unknown[] = [];
	if (action.kind === "tool") {
		events.push(
			{
				event_type: "step.start",
				index: 0,
				step: { type: "thought", signature: "sig_fixture_1" },
			},
			{
				event_type: "step.stop",
				index: 0,
			},
			{
				event_type: "step.start",
				index: 1,
				step: {
					type: "function_call",
					id: action.id ?? "call_vid_1",
					name: action.name,
				},
			},
			{
				event_type: "step.delta",
				index: 1,
				delta: {
					type: "arguments_delta",
					arguments: JSON.stringify(action.args),
				},
			},
			{
				event_type: "step.stop",
				index: 1,
			},
		);
	} else {
		events.push(
			{
				event_type: "step.start",
				index: 0,
				step: { type: "model_output" },
			},
			{
				event_type: "step.delta",
				index: 0,
				delta: { type: "text", text: action.text },
			},
			{
				event_type: "step.stop",
				index: 0,
			},
		);
	}
	const inputTokens = action.inputTokens ?? 1200;
	events.push({
		event_type: "interaction.completed",
		interaction: {
			id: "inter_fixture_1",
			status: "completed",
			usage: {
				total_input_tokens: inputTokens,
				total_output_tokens: 25,
				total_tokens: inputTokens + 25,
				total_cached_tokens: 0,
			},
		},
	});
	return events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("");
}

function buildResponsesSse(
	action: Exclude<MockTurnAction, { kind: "http_error" }>,
): string {
	const item =
		action.kind === "tool"
			? {
					type: "function_call",
					id: "fc_vid_1",
					call_id: action.id ?? "call_vid_1",
					name: action.name,
					status: "completed",
					arguments: JSON.stringify(action.args),
				}
			: {
					type: "message",
					id: "msg_vid_1",
					role: "assistant",
					status: "completed",
					content: [
						{ type: "output_text", text: action.text, annotations: [] },
					],
				};
	const inputTokens = action.inputTokens ?? 1500;
	const events = [
		{
			type: "response.created",
			response: { id: "resp_fixture_1", status: "in_progress" },
		},
		{
			type: "response.output_item.added",
			output_index: 0,
			item:
				action.kind === "tool"
					? { ...item, arguments: "" }
					: { ...item, content: [] },
		},
		{
			type: "response.output_item.done",
			output_index: 0,
			item,
		},
		{
			type: "response.completed",
			response: {
				id: "resp_fixture_1",
				status: "completed",
				output: [item],
				usage: {
					input_tokens: inputTokens,
					output_tokens: 24,
					total_tokens: inputTokens + 24,
					input_tokens_details: { cached_tokens: 0 },
					output_tokens_details: { reasoning_tokens: 0 },
				},
			},
		},
	];
	return events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("");
}

export function makeFakeJwt(): string {
	const header = Buffer.from(
		JSON.stringify({ alg: "none", typ: "JWT" }),
	).toString("base64url");
	const body = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": { chatgpt_account_id: "acct_fixture" },
		}),
	).toString("base64url");
	return `${header}.${body}.sig`;
}

export interface RecordedWireRequest {
	provider: string;
	url: string;
	body: Record<string, unknown>;
}

export async function createVideoSession(
	t: TestContext,
	options: {
		config?: unknown;
		settings?: FixtureSettings;
		model?: { provider: string; id: string };
		before?: ExtensionFactory[];
		after?: ExtensionFactory[];
		twice?: boolean;
		sessionFile?: string;
		registerOpenAiDuplicateModel?: string;
	} = {},
) {
	const dir = await mkdtemp(join(tmpdir(), "proper-video-session-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const configPath = join(dir, CONFIG_FILE);
	if (options.config !== undefined) {
		await writeFile(
			configPath,
			typeof options.config === "string"
				? options.config
				: JSON.stringify(options.config),
		);
	}

	const wireRequests: RecordedWireRequest[] = [];
	const notices: Array<{ message: string; level?: string }> = [];
	const actionQueue: MockTurnAction[] = [];
	let pendingDiagnosticError: string | undefined;

	const makeMockFetch = (
		providerName: string,
		protocol: "interactions" | "responses",
	): typeof fetch => {
		return (async (input, init) => {
			let raw = "";
			if (typeof init?.body === "string") {
				raw = init.body;
			} else if (init?.body instanceof Uint8Array) {
				raw = zstdDecompressSync(init.body).toString("utf8");
			}
			wireRequests.push({
				provider: providerName,
				url: String(input),
				body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
			});
			const next = actionQueue.shift() ?? { kind: "text", text: "done" };
			await next.beforeRespond?.();
			if (next.kind === "http_error") {
				return new Response(next.body, {
					status: next.status,
					headers: { "content-type": "application/json" },
				});
			}
			if (next.kind === "text" && next.diagnosticError) {
				pendingDiagnosticError = next.diagnosticError;
			}
			const sse =
				protocol === "interactions"
					? buildInteractionsSse(next)
					: buildResponsesSse(next);
			return new Response(sse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		}) as typeof fetch;
	};

	const interactionsFetch = makeMockFetch("google-ai-ultra", "interactions");
	const responsesFetch = makeMockFetch("cliproxyapi", "responses");
	const openAiFetch = makeMockFetch("openai", "responses");
	const fakeJwt = makeFakeJwt();

	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		refreshOnCreate: false,
		modelsPath: null,
	});

	modelRuntime.registerProvider("google-ai-ultra", {
		api: "google-interactions",
		baseUrl: "http://127.0.0.1:1/v1beta",
		apiKey: "fixture-token",
		streamSimple: (
			model: Model<Api>,
			context: TranscriptContext,
			streamOptions?: SimpleStreamOptions,
		) =>
			streamGoogleInteractions(model as Model<"google-interactions">, context, {
				...streamOptions,
				maxRetries: 0,
				headers: {
					...streamOptions?.headers,
					authorization: "Bearer fixture-oauth-token",
				},
				fetch: interactionsFetch,
			}),
		models: [
			{
				id: "gemini-4-carbon",
				name: "Gemini Carbon",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 16_384,
			},
		],
	});

	modelRuntime.registerProvider("cliproxyapi", {
		api: "cliproxyapi-codex-responses",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: fakeJwt,
		streamSimple: (
			model: Model<Api>,
			context: TranscriptContext,
			streamOptions?: SimpleStreamOptions,
		) =>
			streamCodexResponses(model as Model<"openai-codex-responses">, context, {
				...streamOptions,
				apiKey: fakeJwt,
				transport: "sse",
				maxRetries: 0,
				fetch: responsesFetch,
			}),
		models: [
			{
				id: "glm-5.3-flash",
				name: "GLM 5.3 Flash",
				reasoning: false,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 65_536,
			},
			{
				id: "claude-opus-5-6",
				name: "Claude Opus 5.6",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
				contextWindow: 200_000,
				maxTokens: 32_768,
			},
		],
	});

	await modelRuntime.setRuntimeApiKey("google-ai-ultra", "fixture-token");
	await modelRuntime.setRuntimeApiKey("cliproxyapi", fakeJwt);

	// Stands in for pi-antigravity-bridge: its own api id, no wire payload, and
	// the agent receives Pi's system prompt and tool results as text.
	const agy = createFauxCore({
		provider: "antigravity",
		models: [{ id: "gemini-helium" }, { id: "claude-sonnet-5-5" }],
	});
	agy.setResponses(
		Array.from({ length: 32 }, () => async (context: TranscriptContext) => {
			wireRequests.push({
				provider: "antigravity",
				url: "agy-bridge",
				body: {
					systemPrompt: getCurrentSystemPrompt(context.messages),
					messages: context.messages,
				},
			});
			const next = actionQueue.shift() ?? { kind: "text", text: "done" };
			if (next.kind === "tool") {
				return fauxAssistantMessage(
					fauxToolCall(next.name, next.args as never, {
						id: next.id ?? "call_agy",
					}),
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage(next.kind === "text" ? next.text : "error");
		}),
	);
	modelRuntime.registerProvider("antigravity", {
		api: "agy-bridge",
		baseUrl: "agy-bridge://antigravity",
		apiKey: "fixture-only",
		streamSimple: agy.streamSimple,
		models: agy.models.map((model) => ({
			id: model.id,
			name: model.name,
			reasoning: false,
			input: ["text", "image"],
			cost: model.cost,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
		})),
	});
	await modelRuntime.setRuntimeApiKey("antigravity", "fixture-only");

	if (options.registerOpenAiDuplicateModel) {
		modelRuntime.registerProvider("openai", {
			api: "openai-responses",
			baseUrl: "http://127.0.0.1:1/openai/v1",
			apiKey: "sk-fixture",
			streamSimple: (
				model: Model<Api>,
				context: TranscriptContext,
				streamOptions?: SimpleStreamOptions,
			) =>
				streamOpenAIResponses(model as Model<"openai-responses">, context, {
					...streamOptions,
					apiKey: "sk-fixture",
					maxRetries: 0,
					fetch: openAiFetch,
				}),
			models: [
				{
					id: options.registerOpenAiDuplicateModel,
					name: "Duplicate ID on Direct OpenAI",
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 16_384,
				},
			],
		});
		await modelRuntime.setRuntimeApiKey("openai", "sk-fixture");
	}

	const getModel = (provider: string, id: string) => {
		const found = modelRuntime.getModel(provider, id);
		if (!found) throw new Error(`Missing fixture model ${provider}/${id}`);
		return found;
	};

	const diagnosticInjector: ExtensionFactory = (pi) => {
		pi.on("message_end", (event) => {
			if (event.message.role !== "assistant" || !pendingDiagnosticError) return;
			const errText = pendingDiagnosticError;
			pendingDiagnosticError = undefined;
			const copy = { ...event.message };
			appendAssistantMessageDiagnostic(
				copy,
				createAssistantMessageDiagnostic(
					"websocket_fallback",
					new Error(errText),
					{ echoedPayload: errText },
				),
			);
			return { message: copy };
		});
	};

	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
		...options.settings,
	});
	const self: ExtensionFactory = (pi) => properVideo(pi, configPath);
	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			diagnosticInjector,
			...(options.before ?? []),
			self,
			...(options.twice ? [self] : []),
			...(options.after ?? []),
		],
	});
	await loader.reload();

	const sessionManager = options.sessionFile
		? SessionManager.open(options.sessionFile, dir)
		: SessionManager.inMemory(dir);
	const initial = options.model ?? {
		provider: "google-ai-ultra",
		id: "gemini-4-carbon",
	};
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		model: getModel(initial.provider, initial.id),
		modelRuntime,
		settingsManager,
		sessionManager,
		resourceLoader: loader,
	});

	session.extensionRunner.setUIContext(
		{
			notify: (message: string, level?: string) => {
				notices.push(level ? { message, level } : { message });
			},
		} as never,
		"tui",
	);
	await session.extensionRunner.emit({
		type: "session_start",
		reason: "startup",
	});
	t.after(async () => {
		await session.extensionRunner.emit({
			type: "session_shutdown",
			reason: "quit",
		});
		session.dispose();
	});

	return {
		dir,
		configPath,
		session,
		settingsManager,
		modelRuntime,
		wireRequests,
		notices,
		enqueue(...actions: MockTurnAction[]) {
			actionQueue.push(...actions);
		},
		getModel,
	};
}
