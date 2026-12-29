import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	DEFAULT_RESERVE_TOKENS,
	formatBytes,
	formatDuration,
	isVideoPath,
	type LoadedVideo,
	loadVideoFile,
	locateVideoFile,
	type VideoWire,
} from "./media.ts";
import {
	CONFIG_FILE,
	ConfigError,
	formatVideoRefMarker,
	injectVideosIntoPayload,
	isGoogleInteractionsPayload,
	isNativeRouteApi,
	isResponsesPayload,
	loadConfig,
	type NativeRoute,
	type PhysicalModel,
	READ_VIDEO_TOOL,
	redactAssistantErrorFields,
	resolveNativeRoute,
	resolveVideoRoute,
	type StagedVideoLookup,
	type VideoConfig,
} from "./payload.ts";

const VIRTUAL_MODEL_API = "pi-virtual";

export type VideoToolDetails = {
	path: string;
	mimeType: string;
	bytes: number;
	durationSeconds: number | null;
} | null;

export interface StagedVideoEntry extends StagedVideoLookup {
	refId: string;
	toolCallId: string;
	mimeType: string;
	rawBytes: number;
	durationSeconds: number | undefined;
	estimatedTokens: number | undefined;
}

// @lat: [[proper-video#Run-scoped store and compaction]]
export class VideoStore {
	private readonly entries = new Map<string, StagedVideoEntry>();
	private rawBytesTotal = 0;
	private pendingTokensTotal = 0;

	get size(): number {
		return this.entries.size;
	}

	get pendingEstimatedTokens(): number {
		return this.pendingTokensTotal;
	}

	remainingBytes(maxRunBytes: number): number {
		return Math.max(0, maxRunBytes - this.rawBytesTotal);
	}

	stage(loaded: LoadedVideo, toolCallId: string): StagedVideoEntry {
		const refId = randomBytes(16).toString("hex");
		const entry: StagedVideoEntry = {
			refId,
			toolCallId,
			filename: loaded.filename,
			container: loaded.container,
			mimeType: loaded.mimeType,
			rawBytes: loaded.rawBytes,
			data: loaded.data,
			durationSeconds: loaded.durationSeconds,
			estimatedTokens: loaded.estimatedTokens,
		};
		this.entries.set(refId, entry);
		this.rawBytesTotal += loaded.rawBytes;
		this.pendingTokensTotal += loaded.estimatedTokens ?? 0;
		return entry;
	}

	get(refId: string): StagedVideoEntry | undefined {
		return this.entries.get(refId);
	}

	revokeByToolCallId(toolCallId: string): void {
		for (const [refId, entry] of this.entries) {
			if (entry.toolCallId !== toolCallId) continue;
			this.entries.delete(refId);
			this.rawBytesTotal = Math.max(0, this.rawBytesTotal - entry.rawBytes);
			this.pendingTokensTotal = Math.max(
				0,
				this.pendingTokensTotal - (entry.estimatedTokens ?? 0),
			);
		}
	}

	markUsageReported(): void {
		this.pendingTokensTotal = 0;
	}

	secrets(): string[] {
		return Array.from(this.entries.values(), (entry) => entry.data);
	}

	clear(): void {
		this.entries.clear();
		this.rawBytesTotal = 0;
		this.pendingTokensTotal = 0;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVirtualSelection(model: ExtensionContext["model"]): boolean {
	if (!model) return false;
	return (
		model.api === VIRTUAL_MODEL_API ||
		(model.provider === "llm-router" && model.id === "auto")
	);
}

function findAssistantForToolCall(
	ctx: ExtensionContext,
	toolCallId: string,
	toolName: string,
): PhysicalModel | undefined {
	const branch = ctx.sessionManager?.getBranch?.();
	if (!Array.isArray(branch)) return undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "message") continue;
		const msg = entry.message;
		if (msg.role !== "assistant" || msg.api === VIRTUAL_MODEL_API) continue;
		if (
			!Array.isArray(msg.content) ||
			!msg.content.some(
				(part) =>
					part.type === "toolCall" &&
					part.id === toolCallId &&
					part.name === toolName,
			)
		) {
			continue;
		}
		const registered = ctx.modelRegistry?.find?.(msg.provider, msg.model);
		return {
			provider: msg.provider,
			api: registered?.api ?? msg.api,
			id: msg.model,
			...(registered?.contextWindow !== undefined
				? { contextWindow: registered.contextWindow }
				: {}),
		};
	}
	return undefined;
}

/** The selected model, unless it is a virtual one that names no real route yet. */
function concreteSelection(ctx: ExtensionContext): PhysicalModel | undefined {
	const selected = ctx.model;
	if (!selected || isVirtualSelection(selected)) return undefined;
	return {
		provider: selected.provider,
		api: selected.api,
		id: selected.id,
		contextWindow: selected.contextWindow,
	};
}

export function resolveExecutionModel(
	ctx: ExtensionContext,
	toolCallId: string,
	toolName = READ_VIDEO_TOOL,
): PhysicalModel | undefined {
	return (
		findAssistantForToolCall(ctx, toolCallId, toolName) ??
		concreteSelection(ctx)
	);
}

const nativeAdvice = (route: NativeRoute) =>
	`your native ${route.tool} tool, which accepts real filesystem paths for media on this model (${route.options})`;

export function resolvePayloadModel(
	ctx: ExtensionContext,
	payload: unknown,
	config: VideoConfig,
): PhysicalModel | undefined {
	if (!isRecord(payload) || typeof payload.model !== "string" || !payload.model)
		return undefined;
	const payloadModelId = payload.model;
	const selected = ctx.model;
	if (!selected) return undefined;

	// Concrete selection: must match payload.model directly; never consult older turns.
	if (!isVirtualSelection(selected)) {
		if (selected.id !== payloadModelId) return undefined;
		return {
			provider: selected.provider,
			api: selected.api,
			id: selected.id,
			contextWindow: selected.contextWindow,
		};
	}

	// Virtual selection: resolve physical candidates from the model registry and fail closed
	// whenever any candidate matching the wire shape is unauthorized.
	const allPhysical = (ctx.modelRegistry?.getAll?.() ?? []).filter(
		(candidate) =>
			candidate.api !== VIRTUAL_MODEL_API && candidate.id === payloadModelId,
	);
	if (allPhysical.length === 0) return undefined;

	const toPhysical = (
		candidate: (typeof allPhysical)[number],
	): PhysicalModel => ({
		provider: candidate.provider,
		api: candidate.api,
		id: candidate.id,
		contextWindow: candidate.contextWindow,
	});

	let expectedWire: VideoWire;
	let candidates: PhysicalModel[];
	if (isGoogleInteractionsPayload(payload)) {
		expectedWire = "google-interactions";
		candidates = allPhysical
			.filter((candidate) => candidate.api === "google-interactions")
			.map(toPhysical);
	} else if (isResponsesPayload(payload)) {
		expectedWire = "cliproxyapi-responses";
		candidates = allPhysical
			.filter(
				(candidate) =>
					candidate.api !== "google-interactions" &&
					!isNativeRouteApi(candidate.api),
			)
			.map(toPhysical);
	} else {
		return undefined;
	}

	if (candidates.length === 0) return undefined;
	if (
		!candidates.every(
			(candidate) => resolveVideoRoute(candidate, config) === expectedWire,
		)
	) {
		return undefined;
	}
	return candidates[0];
}

function isMediaBlocked(pi: ExtensionAPI): boolean {
	const settings = pi.getSettings?.();
	return !settings || settings.images?.blockImages === true;
}

function resolveReserveTokens(
	pi: ExtensionAPI,
	model: PhysicalModel | undefined,
): number {
	const compaction = pi.getSettings?.()?.compaction as
		| {
				reserveTokens?: unknown;
				modelOverrides?: Record<string, { reserveTokens?: unknown }>;
		  }
		| undefined;
	const modelKey = model ? `${model.provider}/${model.id}` : undefined;
	const override = modelKey
		? compaction?.modelOverrides?.[modelKey]?.reserveTokens
		: undefined;
	if (
		typeof override === "number" &&
		Number.isSafeInteger(override) &&
		override >= 0
	) {
		return override;
	}
	const ordinary = compaction?.reserveTokens;
	if (
		typeof ordinary === "number" &&
		Number.isSafeInteger(ordinary) &&
		ordinary >= 0
	) {
		return ordinary;
	}
	return DEFAULT_RESERVE_TOKENS;
}

function formatStagedSummary(entry: StagedVideoEntry): string {
	const parts = [entry.mimeType, formatBytes(entry.rawBytes)];
	if (entry.durationSeconds !== undefined) {
		parts.push(`~${formatDuration(entry.durationSeconds)}`);
	} else {
		parts.push(`${entry.container.toUpperCase()}, duration unknown`);
	}
	if (entry.estimatedTokens !== undefined) {
		parts.push(
			`~${entry.estimatedTokens.toLocaleString("en-US")} tokens/request`,
		);
	}
	return `Prepared video ${entry.filename} (${parts.join(", ")}). Native video accompanies this result during the active run on supported models; if no video accompanies this result on a later turn or after a model switch, call ${READ_VIDEO_TOOL} again. ${formatVideoRefMarker(entry.refId)}`;
}

const readVideoParameters = Type.Object({
	path: Type.String({
		description:
			"Path to the local video file to inspect (MP4, MOV, WebM, or MKV on supported routes)",
	}),
});

// @lat: [[proper-video#Architectural boundary]]
export default function properVideo(
	pi: ExtensionAPI,
	configPath = join(getAgentDir(), CONFIG_FILE),
): void {
	const store = new VideoStore();
	const reportedErrors = new Set<string>();
	let lastRequestInjectedVideo = false;

	const reportOnce = (
		ctx: ExtensionContext | undefined,
		message: string,
		level: "warning" | "error" = "error",
	) => {
		if (reportedErrors.has(message)) return;
		reportedErrors.add(message);
		ctx?.ui?.notify?.(message, level);
	};

	const readConfig = (
		ctx: ExtensionContext | undefined,
	): VideoConfig | undefined => {
		try {
			return loadConfig(configPath);
		} catch (error) {
			if (error instanceof ConfigError) {
				reportOnce(ctx, `proper-video: ${error.message}`, "error");
				return undefined;
			}
			throw error;
		}
	};

	const resetSessionState = () => {
		store.clear();
		reportedErrors.clear();
		lastRequestInjectedVideo = false;
	};

	pi.registerTool({
		name: READ_VIDEO_TOOL,
		label: READ_VIDEO_TOOL,
		description:
			"Attach a local video file (MP4, MOV, WebM, or MKV on supported routes) so a video-capable model can inspect motion, timing, and audio directly during the current run.",
		promptSnippet: "Inspect local video files natively on video-capable models",
		promptGuidelines: [
			`Use ${READ_VIDEO_TOOL} instead of read for local video files (.mp4, .mov, .webm, .mkv). Staged videos stay attached only for the active run.`,
		],
		parameters: readVideoParameters,
		exposure: "model-only",
		executionMode: "sequential",
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			if (isMediaBlocked(pi)) {
				return {
					content: [
						{
							type: "text",
							text: "Video omitted: media attachments are disabled by settings (images.blockImages).",
						},
					],
					details: null,
				};
			}
			const config = readConfig(ctx);
			if (!config?.enabled) {
				return {
					content: [
						{
							type: "text",
							text: `Video omitted: ${!config ? "proper-video configuration is invalid" : "proper-video is disabled"}.`,
						},
					],
					details: null,
				};
			}
			const model = resolveExecutionModel(ctx, toolCallId);
			const native = resolveNativeRoute(model, config);
			if (native) {
				const path = await locateVideoFile(
					params.path,
					ctx.cwd || process.cwd(),
					signal,
				);
				return {
					content: [
						{
							type: "text",
							text: `Video not attached: this model reads video itself. Open ${path} with ${nativeAdvice(native)}.`,
						},
					],
					details: null,
				};
			}
			const wire = resolveVideoRoute(model, config);
			if (!wire) {
				const label = model
					? `${model.provider}/${model.id}`
					: "current selection";
				return {
					content: [
						{
							type: "text",
							text: `Video omitted: model ${label} does not support native video input through proper-video.`,
						},
					],
					details: null,
				};
			}

			const usage = ctx.getContextUsage?.();
			const contextWindow = usage?.contextWindow ?? model?.contextWindow ?? 0;
			const reserveTokens = resolveReserveTokens(pi, model);
			const loaded = await loadVideoFile({
				rawPath: params.path,
				cwd: ctx.cwd || process.cwd(),
				wire,
				maxFileBytes: config.maxFileBytes,
				remainingRunBytes: store.remainingBytes(config.maxRunBytes),
				...(contextWindow > 0
					? {
							contextBudget: {
								contextWindow,
								usedTokens: usage?.tokens ?? null,
								pendingTokens: store.pendingEstimatedTokens,
								reserveTokens,
							},
						}
					: {}),
				...(signal ? { signal } : {}),
			});

			const entry = store.stage(loaded, toolCallId);
			const details: VideoToolDetails = {
				path: loaded.resolvedPath,
				mimeType: loaded.mimeType,
				bytes: loaded.rawBytes,
				durationSeconds: loaded.durationSeconds ?? null,
			};
			return {
				content: [
					{
						type: "text",
						text: formatStagedSummary(entry),
					},
				],
				details,
			};
		},
	});

	pi.on("tool_call", (event, ctx) => {
		if (!isToolCallEventType("read", event)) return;
		if (!isVideoPath(event.input.path)) return;
		const active = pi.getActiveTools?.() ?? [];
		if (!active.includes(READ_VIDEO_TOOL)) return;
		const config = readConfig(ctx);
		if (config && !config.enabled) return;
		const blocked = "Video files cannot be read as text with read";
		if (!config) {
			return {
				block: true,
				reason: `${blocked}, and ${CONFIG_FILE} is invalid. Fix ${CONFIG_FILE} first.`,
			};
		}
		if (isMediaBlocked(pi)) {
			return {
				block: true,
				reason: `${blocked}. Media attachments are disabled by settings (images.blockImages).`,
			};
		}
		const model = resolveExecutionModel(ctx, event.toolCallId, "read");
		const native = resolveNativeRoute(model, config);
		// An unresolved virtual model may still be routed to one that takes video.
		const next = native
			? `Open it with ${nativeAdvice(native)}.`
			: !model || resolveVideoRoute(model, config)
				? `Call ${READ_VIDEO_TOOL} instead.`
				: "This model has no native video input through proper-video.";
		return { block: true, reason: `${blocked}. ${next}` };
	});

	pi.on("before_provider_request", (event, ctx) => {
		lastRequestInjectedVideo = false;
		if (store.size === 0) return;
		try {
			if (isMediaBlocked(pi)) return;
			const config = readConfig(ctx);
			if (!config?.enabled) return;
			const model = resolvePayloadModel(ctx, event.payload, config);
			const wire = resolveVideoRoute(model, config);
			if (!model || !wire) {
				const target = model
					? `${model.provider}/${model.id}`
					: "active request model";
				reportOnce(
					ctx,
					`proper-video: skipped staged video because ${target} does not accept native video.`,
					"warning",
				);
				return;
			}
			const result = injectVideosIntoPayload(
				event.payload,
				wire,
				model.id,
				(refId) => store.get(refId),
			);
			for (const skipped of result.skippedUnsupportedContainer) {
				reportOnce(
					ctx,
					`proper-video: skipped "${skipped}" because its container is unsupported on ${wire}.`,
					"warning",
				);
			}
			if (result.injectedCount === 0) return;
			lastRequestInjectedVideo = true;
			return result.payload;
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			reportOnce(
				ctx,
				`proper-video: failed to attach video payload (${detail}).`,
				"error",
			);
			return;
		}
	});

	pi.on("cache_warming_decision", () => {
		if (lastRequestInjectedVideo && store.size === 0) return { action: "stop" };
		return;
	});

	// @lat: [[proper-video#Native agent routes]]
	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType === "user") {
			store.clear();
		}
		const config = isMediaBlocked(pi) ? undefined : readConfig(ctx);
		const model = concreteSelection(ctx);
		// Agent bridges forward Pi's prompt verbatim, so the tool's lines must be
		// true for this run's model. A virtual selection keeps generic lines while enabled.
		if (config?.enabled && (!model || resolveVideoRoute(model, config))) {
			return;
		}
		const native = config && resolveNativeRoute(model, config);
		const { toolSnippets, toolGuidelines } = event.systemPromptOptions;
		// Blank, not deleted: Pi merges its base lines back over deleted keys before each later turn.
		toolSnippets[READ_VIDEO_TOOL] = "";
		if (native) {
			toolGuidelines[READ_VIDEO_TOOL] = [
				`Local video files: open them directly with ${nativeAdvice(native)}. Do not use read, ${READ_VIDEO_TOOL}, or frame extraction for them.`,
				native.limits,
			];
		} else {
			toolGuidelines[READ_VIDEO_TOOL] = [];
		}
	});

	pi.on("agent_settled", () => {
		store.clear();
	});

	pi.on("session_start", resetSessionState);
	pi.on("session_tree", () => {
		store.clear();
		lastRequestInjectedVideo = false;
	});
	pi.on("session_shutdown", resetSessionState);

	pi.on("message_end", (event) => {
		if (event.message.role === "toolResult") {
			if (event.message.toolName === READ_VIDEO_TOOL && event.message.isError) {
				store.revokeByToolCallId(event.message.toolCallId);
			}
			return;
		}
		if (event.message.role !== "assistant") return;
		if (
			lastRequestInjectedVideo &&
			event.message.stopReason !== "error" &&
			event.message.stopReason !== "aborted"
		) {
			store.markUsageReported();
		}
		const scrubbed = redactAssistantErrorFields(event.message, store.secrets());
		if (scrubbed === event.message) return;
		return { message: scrubbed };
	});
}
