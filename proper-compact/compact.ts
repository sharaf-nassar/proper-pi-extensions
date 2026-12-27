import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	AssistantMessage,
	Message,
	SimpleStreamOptions,
	Usage,
} from "@earendil-works/pi-ai";
import {
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type SessionBeforeCompactEvent,
	type SessionBeforeTreeEvent,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	assemble,
	type CheckpointRequest,
	CompactError,
	earlierSegments,
	estimateTokens,
	fitTranscript,
	liveInstruction,
	parseSummary,
	ROLE,
	transcriptPrompt,
} from "./checkpoint.ts";
import { applyEdits, bytes, recall, serializeMessages } from "./context.ts";
import { type LiveRequest, LiveRequests, liveReasoning } from "./live.ts";

type Model = NonNullable<ExtensionContext["model"]>;
type Thinking = NonNullable<ExtensionContext["thinkingLevel"]>;
export interface Config {
	enabled: boolean;
	model: string | null;
	thinking: Thinking | null;
	maxInputTokens: number | null;
	maxOutputTokens: number | null;
	timeoutMs: number;
	onError: "stock" | "cancel";
}
export const DEFAULTS: Config = {
	enabled: true,
	model: null,
	thinking: "low",
	maxInputTokens: null,
	maxOutputTokens: null,
	timeoutMs: 300000,
	onError: "stock",
};
const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];
const ATTEMPT = "proper-compact:attempt";
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// @lat: [[proper-compact#Configuration]]
export function parseConfig(value: unknown): Config {
	if (!isRecord(value))
		throw new CompactError("Configuration must be a JSON object.");
	// Releases before 0.5.0 saved maxCalls. One request now holds any source.
	const { maxCalls: _retired, ...settings } = value;
	for (const key of Object.keys(settings)) {
		if (!Object.hasOwn(DEFAULTS, key))
			throw new CompactError(`Unknown configuration key: ${key}`);
	}
	const config = { ...DEFAULTS, ...settings };
	if (typeof config.enabled !== "boolean")
		throw new CompactError("enabled must be boolean.");
	if (
		config.model !== null &&
		(typeof config.model !== "string" || !/^[^\s/]+\/\S+$/.test(config.model))
	) {
		throw new CompactError(
			"model must be null or an exact provider/model identifier.",
		);
	}
	if (
		config.thinking !== null &&
		(typeof config.thinking !== "string" ||
			!THINKING_LEVELS.includes(config.thinking))
	) {
		throw new CompactError("Invalid thinking level.");
	}
	for (const [key, min, max] of [
		["maxInputTokens", 2048, 10000000],
		["maxOutputTokens", 1024, 131072],
		["timeoutMs", 1000, 600000],
	] as const) {
		const number = config[key];
		if (key.startsWith("max") && key.endsWith("Tokens") && number === null)
			continue;
		if (
			typeof number !== "number" ||
			!Number.isSafeInteger(number) ||
			number < min ||
			number > max
		) {
			throw new CompactError(
				`${key} must be an integer between ${min} and ${max}.`,
			);
		}
	}
	if (config.onError !== "stock" && config.onError !== "cancel")
		throw new CompactError("onError must be stock or cancel.");
	return config as Config;
}
export async function loadConfig(path: string): Promise<Config> {
	try {
		return parseConfig(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if (missing(error)) return { ...DEFAULTS };
		if (error instanceof SyntaxError)
			throw new CompactError("Invalid JSON in proper-compact configuration.");
		throw error;
	}
}
export async function saveConfig(path: string, config: Config): Promise<void> {
	const validated = parseConfig(config);
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

// @lat: [[proper-compact#Settings menu]]
async function settingsMenu(
	ctx: ExtensionContext,
	path: string,
	signal: AbortSignal,
): Promise<void> {
	const fields = [
		["enabled", "Enabled"],
		["model", "Model"],
		["thinking", "Thinking"],
		["maxInputTokens", "Input token limit"],
		["maxOutputTokens", "Output token limit"],
		["timeoutMs", "Timeout (ms)"],
		["onError", "On error"],
	] as const;
	while (!signal.aborted) {
		const current = await loadConfig(path);
		if (signal.aborted) return;
		if (!ctx.hasUI) {
			notify(
				ctx,
				`${path}\n${JSON.stringify(current, null, 2)}\nThe menu requires a UI. Pass a JSON object to /compact-config to update settings.`,
				"info",
			);
			return;
		}
		const options = fields.map(([key, label]) => {
			const value = current[key];
			const display =
				typeof value === "boolean"
					? value
						? "on"
						: "off"
					: (value ??
						(key === "model"
							? "current session model"
							: key === "thinking"
								? "inherit session"
								: "automatic"));
			return `${label}: ${display}`;
		});
		const action = await ctx.ui.select(
			"proper-compact settings (changes save immediately)",
			[...options, "Done"],
			{ signal },
		);
		if (signal.aborted || action === undefined || action === "Done") return;
		const field = fields[options.indexOf(action)];
		if (!field) return;
		const [key, label] = field;
		let choices: [string, unknown][] | undefined;
		if (key === "enabled")
			choices = [
				["on", true],
				["off", false],
			];
		else if (key === "thinking")
			choices = [
				["Inherit session", null],
				...THINKING_LEVELS.map((level): [string, unknown] => [level, level]),
			];
		else if (key === "onError")
			choices = [
				["Stock Pi (tool-output truncation applies)", "stock"],
				["Cancel (keep original history)", "cancel"],
			];
		else if (key === "model") {
			const names = ctx.modelRegistry
				.getAvailable()
				.filter(
					(model) =>
						!ctx.scopedModels.length ||
						ctx.scopedModels.some(
							(entry) =>
								entry.model.provider === model.provider &&
								entry.model.id === model.id,
						),
				)
				.map((model) => `${model.provider}/${model.id}`)
				.sort();
			choices = [
				["Current session model", null],
				...names.map((name): [string, unknown] => [name, name]),
			];
		}
		let value: unknown;
		if (choices) {
			choices.sort(
				(a, b) => Number(b[1] === current[key]) - Number(a[1] === current[key]),
			);
			const selected = await ctx.ui.select(
				label,
				choices.map(([name]) => name),
				{ signal },
			);
			value = choices.find(([name]) => name === selected)?.[1];
		} else {
			const input = await ctx.ui.input(
				key === "maxInputTokens" || key === "maxOutputTokens"
					? `${label} (blank or auto = automatic)`
					: label,
				String(current[key] ?? "auto"),
				{ signal },
			);
			if (input !== undefined) {
				const text = input.trim();
				value =
					(key === "maxInputTokens" || key === "maxOutputTokens") &&
					(!text || text.toLowerCase() === "auto")
						? null
						: Number(text);
			}
		}
		if (signal.aborted) return;
		if (value === undefined) continue;
		try {
			if (key === "model" && typeof value === "string")
				resolveModel(ctx, value);
			// Re-read after the dialog so unrelated edits made while it was open survive.
			const next = parseConfig({ ...(await loadConfig(path)), [key]: value });
			if (signal.aborted) return;
			await saveConfig(path, next);
		} catch (error) {
			if (!(error instanceof CompactError)) throw error;
			if (signal.aborted) return;
			notify(ctx, error.message);
		}
	}
}

export function resolveModel(
	ctx: ExtensionContext,
	configured: string | null,
): Model {
	const current = ctx.model;
	// The session copy keeps session-adjusted limits, such as proper-base /tokens.
	const model =
		configured === null ||
		(current && `${current.provider}/${current.id}` === configured)
			? current
			: ctx.modelRegistry
					.getAvailable()
					.find(
						(candidate) =>
							`${candidate.provider}/${candidate.id}` === configured,
					);
	if (!model)
		throw new CompactError(
			"Summarizer model is unavailable; configure an authenticated provider/model.",
		);
	if (
		ctx.scopedModels.length &&
		!ctx.scopedModels.some(
			(entry) =>
				entry.model.provider === model.provider && entry.model.id === model.id,
		)
	) {
		throw new CompactError(
			"Summarizer model is outside this session's model scope.",
		);
	}
	if (
		!Number.isSafeInteger(model.contextWindow) ||
		model.contextWindow <= 0 ||
		!Number.isSafeInteger(model.maxTokens) ||
		model.maxTokens < 1024
	) {
		throw new CompactError("Summarizer has unusable context or output limits.");
	}
	return model;
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}
function addUsage(total: Usage, usage: Usage): void {
	for (const key of [
		"input",
		"output",
		"cacheRead",
		"cacheWrite",
		"totalTokens",
	] as const) {
		if (!Number.isFinite(usage[key]) || usage[key] < 0)
			throw new CompactError("Provider returned invalid usage metadata.");
		total[key] += usage[key];
	}
	for (const key of ["cacheWrite1h", "reasoning"] as const) {
		if (usage[key] !== undefined) total[key] = (total[key] ?? 0) + usage[key];
	}
	for (const key of [
		"input",
		"output",
		"cacheRead",
		"cacheWrite",
		"total",
	] as const) {
		if (!Number.isFinite(usage.cost[key]) || usage.cost[key] < 0)
			throw new CompactError("Provider returned invalid cost metadata.");
		total.cost[key] += usage.cost[key];
	}
	// Pi marks combined usage provider-billed only when every part is.
	total.cost.totalFromProvider =
		total.cost.totalFromProvider !== false &&
		usage.cost.totalFromProvider === true;
}
async function untilAborted<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	let abort: () => void = () => {};
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				abort = () => reject(new CompactError("Summary interrupted."));
				signal.addEventListener("abort", abort, { once: true });
				if (signal.aborted) abort();
			}),
		]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}
interface Attempt {
	calls: number;
	usage: Usage;
	estimatedInputTokens: number;
	model?: string;
	/** Which request produced the checkpoint: a cached replay or a transcript. */
	source?: "live" | "transcript";
	errors: string[];
}
export interface SummaryInput
	extends Omit<CheckpointRequest, "checkpointBytes"> {
	records: (limit: number) => string[];
	keptMessages: number;
	live?: LiveRequest | undefined;
}

// Checkpoints have needed under 9,000 output tokens; the rest is for reasoning.
const MAX_OUTPUT_TOKENS = 64_000;
const CHECKPOINT_BYTES = 32 * 1024;

// @lat: [[proper-compact#Provider routing and usage]]
async function request(
	ctx: ExtensionContext,
	model: Model,
	messages: Message[],
	options: Partial<SimpleStreamOptions>,
	config: Config,
	signal: AbortSignal,
	attempt: Attempt,
): Promise<AssistantMessage> {
	signal.throwIfAborted();
	attempt.model = `${model.provider}/${model.id}`;
	attempt.calls++;
	const stream = ctx.modelRegistry.streamSimple(
		model,
		{ messages },
		{ signal, maxRetries: 0, timeoutMs: config.timeoutMs, ...options },
	);
	const response = await untilAborted(stream.result(), signal);
	addUsage(attempt.usage, response.usage);
	signal.throwIfAborted();
	return response;
}

function reasoningOption(level: Thinking | null | undefined) {
	return level && level !== "off" ? { reasoning: level } : {};
}

async function summarizeLive(
	input: SummaryInput,
	live: LiveRequest,
	config: Config,
	ctx: ExtensionContext,
	signal: AbortSignal,
	attempt: Attempt,
	observe: LiveRequests["observe"],
): Promise<string> {
	attempt.source = "live";
	const content = liveInstruction(
		{ ...input, checkpointBytes: CHECKPOINT_BYTES },
		input.keptMessages,
	);
	// Everything but the last message repeats the session's own request.
	const ask = async (note: string) => {
		const response = await request(
			ctx,
			live.model,
			[
				...live.messages,
				{ role: "user", content: content + note, timestamp: Date.now() },
			],
			{
				...reasoningOption(liveReasoning(live, config.thinking)),
				...(config.maxOutputTokens
					? { maxTokens: config.maxOutputTokens }
					: {}),
				sessionId: ctx.sessionManager.getSessionId(),
				disableContinuation: true,
				onPayload: live.verify,
			},
			config,
			signal,
			attempt,
		);
		return { response, cached: observe(live.model, response.usage) };
	};
	const { response, cached } = await ask("");
	try {
		return parseSummary(response, CHECKPOINT_BYTES);
	} catch (error) {
		// Asking again is cheap only while the conversation is billed as cached.
		if (
			!(error instanceof CompactError) ||
			!cached ||
			response.stopReason === "error"
		)
			throw error;
		attempt.errors.push(error.message);
		const second = await ask(
			`\n\nYour previous reply was rejected: ${error.message} Follow the format exactly.`,
		);
		return parseSummary(second.response, CHECKPOINT_BYTES);
	}
}

async function summarizeTranscript(
	input: SummaryInput,
	config: Config,
	ctx: ExtensionContext,
	signal: AbortSignal,
	attempt: Attempt,
): Promise<string> {
	attempt.source = "transcript";
	const selected = resolveModel(ctx, config.model);
	const outputTokens = Math.min(
		config.maxOutputTokens ??
			Math.min(MAX_OUTPUT_TOKENS, Math.floor(selected.contextWindow / 4)),
		selected.maxTokens,
	);
	const inputTokens = Math.min(
		config.maxInputTokens ?? Infinity,
		Math.floor((selected.contextWindow - outputTokens - 4096) * 0.95),
	);
	const checkpointBytes = Math.min(CHECKPOINT_BYTES, outputTokens * 4);
	const build = (transcript: string) =>
		transcriptPrompt({ ...input, checkpointBytes }, transcript);
	const estimate = (transcript: string) =>
		estimateTokens(ROLE + build(transcript), selected.id) + 256;
	const transcript = fitTranscript(
		input.records,
		(candidate) => estimate(candidate) <= inputTokens,
	);
	attempt.estimatedInputTokens += estimate(transcript);
	const response = await request(
		ctx,
		// The clone constrains Pi's additive Anthropic/Bedrock thinking budget.
		// Codex transports may still omit a wire cap; validation bounds the text.
		{ ...selected, maxTokens: outputTokens },
		[
			{ role: "system", content: ROLE, timestamp: Date.now() },
			{ role: "user", content: build(transcript), timestamp: Date.now() },
		],
		{
			...reasoningOption(config.thinking ?? ctx.thinkingLevel),
			maxTokens: outputTokens,
			cacheRetention: "none",
			sessionId: randomUUID(),
		},
		config,
		signal,
		attempt,
	);
	return parseSummary(response, checkpointBytes);
}

/** Try the cached replay when there is one, then a clipped transcript. */
export async function summarize(
	input: SummaryInput,
	config: Config,
	ctx: ExtensionContext,
	signal: AbortSignal,
	attempt: Attempt,
	observe: LiveRequests["observe"],
): Promise<string> {
	if (input.live) {
		// Half the deadline, so a stalled replay leaves time for the transcript.
		const deadline = AbortSignal.timeout(Math.floor(config.timeoutMs / 2));
		try {
			return await summarizeLive(
				input,
				input.live,
				config,
				ctx,
				AbortSignal.any([signal, deadline]),
				attempt,
				observe,
			);
		} catch (error) {
			if (signal.aborted) throw error;
			if (!(error instanceof CompactError) && !deadline.aborted) throw error;
			attempt.errors.push(
				deadline.aborted
					? "Live summary timed out."
					: (error as CompactError).message,
			);
		}
	}
	return summarizeTranscript(input, config, ctx, signal, attempt);
}

/** Messages the model still sees after the cut, as it sees them. */
function countKept(ctx: ExtensionContext, firstKeptEntryId: string): number {
	const { entries } = ctx.sessionManager.buildSessionProjection();
	const start = entries.findIndex(
		({ sourceEntry }) => sourceEntry.id === firstKeptEntryId,
	);
	return convertToLlm(
		entries
			.slice(start < 0 ? undefined : start)
			.flatMap(({ messages }) => messages),
	).filter(({ role }) => role !== "system").length;
}

function notify(
	ctx: ExtensionContext,
	text: string,
	level: "info" | "warning" = "warning",
): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else console.error(text);
}

// @lat: [[proper-compact#Lifecycle and fallback]]
export default function properCompact(
	pi: ExtensionAPI,
	configPath = join(getAgentDir(), "proper-compact.json"),
): void {
	let lifetime = new AbortController();
	const liveRequests = new LiveRequests(pi);
	pi.on("session_start", () => {
		lifetime.abort();
		lifetime = new AbortController();
	});
	pi.on("session_shutdown", () => {
		lifetime.abort();
	});
	async function generate(
		prepare: (config: Config) => SummaryInput,
		ctx: ExtensionContext,
		signal: AbortSignal,
	): Promise<
		| { cancel: true }
		| { summary: string; usage: Usage; details: Record<string, unknown> }
		| undefined
	> {
		const generation = lifetime.signal;
		if (signal.aborted || generation.aborted) return { cancel: true } as const;
		let config = DEFAULTS;
		const attempt: Attempt = {
			calls: 0,
			usage: emptyUsage(),
			estimatedInputTokens: 0,
			errors: [],
		};
		let deadline: AbortSignal | undefined;
		const record = (status: string) => {
			if (generation.aborted || !attempt.calls) return;
			pi.appendEntry(ATTEMPT, { status, ...attempt });
			// Pi counts a stored summary's usage itself. Other attempts spend tokens
			// no entry carries, so Pi 1.8.0 adds them to the footer cost from here.
			const [provider = "", ...id] = attempt.model?.split("/") ?? [];
			if (status !== "generated")
				pi.appendUsage?.({
					kind: "proper-compact",
					provider,
					model: id.join("/"),
					usage: attempt.usage,
					note: status,
				});
		};
		try {
			config = await loadConfig(configPath);
			if (signal.aborted || generation.aborted) return { cancel: true };
			if (!config.enabled) return undefined;
			deadline = AbortSignal.timeout(config.timeoutMs);
			const combined = AbortSignal.any([signal, generation, deadline]);
			const summary = await summarize(
				prepare(config),
				config,
				ctx,
				combined,
				attempt,
				(model, usage) => liveRequests.observe(model, usage),
			);
			if (signal.aborted || generation.aborted) {
				record("cancelled");
				return { cancel: true } as const;
			}
			record("generated");
			return {
				summary,
				usage: attempt.usage,
				details: {
					model: attempt.model,
					source: attempt.source,
					calls: attempt.calls,
				},
			};
		} catch (error) {
			if (signal.aborted || generation.aborted) {
				record("cancelled");
				return { cancel: true } as const;
			}
			if (!(error instanceof CompactError) && !deadline?.aborted) throw error;
			const reason = deadline?.aborted
				? "Summary deadline exceeded."
				: error instanceof CompactError
					? error.message
					: "Summary interrupted.";
			attempt.errors.push(reason);
			record("failed");
			notify(
				ctx,
				`proper-compact: ${reason} ${config.onError === "stock" ? "Using stock Pi summarization; its tool-output truncation applies." : "Cancelled; original history remains intact."}`,
			);
			return config.onError === "cancel"
				? ({ cancel: true } as const)
				: undefined;
		}
	}
	pi.on(
		"session_before_compact",
		async (event: SessionBeforeCompactEvent, ctx) => {
			const { preparation: p, branchEntries: branch } = event;
			// A virtual model may not declare a window.
			const window = ctx.model?.contextWindow || 200_000;
			const earlier = earlierSegments(branch, p.previousSummary);
			// Earlier checkpoints are kept word for word until they would crowd the
			// window. Only then does one request fold them into a new one.
			const replaces =
				bytes(earlier.join("")) > Math.min(48 * 1024, window * 0.3);
			const result = await generate(
				(config) => ({
					mode: p.isSplitTurn ? "split-turn" : "history",
					focus: event.customInstructions ?? "",
					earlier,
					replaces,
					records: (limit) => [
						...serializeMessages(
							p.messagesToSummarize,
							branch,
							"history",
							limit,
						),
						...serializeMessages(
							p.turnPrefixMessages,
							branch,
							"turn-prefix",
							limit,
						),
					],
					keptMessages: countKept(ctx, p.firstKeptEntryId),
					live: liveRequests.prepare(ctx, branch, p.tokensBefore, config.model),
				}),
				ctx,
				event.signal,
			);
			if (!result || "cancel" in result) return result;
			const { summary, segments } = assemble(
				result.summary,
				replaces ? [] : earlier,
				branch,
				p.firstKeptEntryId,
				window,
			);
			return {
				compaction: {
					summary,
					usage: result.usage,
					details: {
						properCompact: { version: 2, ...result.details, segments },
					},
					firstKeptEntryId: p.firstKeptEntryId,
					tokensBefore: p.tokensBefore,
				},
			};
		},
	);
	pi.on("session_before_tree", async (event: SessionBeforeTreeEvent, ctx) => {
		const p = event.preparation;
		if (!p.userWantsSummary || p.replaceInstructions) return undefined;
		// Stock Pi honors context edits here since 1.5.0.
		const entries = applyEdits(p.entriesToSummarize);
		const messages = entries.flatMap(sessionEntryToContextMessages);
		const result = await generate(
			() => ({
				mode: "branch",
				focus: p.customInstructions ?? "",
				earlier: [],
				replaces: false,
				records: (limit) =>
					serializeMessages(messages, entries, "branch", limit),
				keptMessages: 0,
			}),
			ctx,
			event.signal,
		);
		if (!result || "cancel" in result) return result;
		return {
			summary: {
				summary: `${result.summary}\n\nOriginal text from this branch is available through compact_recall. Summaries are lossy; verify exact evidence before relying on it.`,
				usage: result.usage,
				details: { properCompact: { version: 2, ...result.details } },
			},
		};
	});
	pi.registerTool({
		name: "compact_recall",
		label: "Compaction recall",
		description:
			"Look up original text that compaction removed from context: user messages, files as they were read, tool output, and referenced branches. query finds the passages that best match your words (exact phrase first, then most words), newest first. role lists or narrows by author. entryId returns one entry's text in pages. offset counts characters with entryId, matches otherwise. No arbitrary files, other sessions, private thinking, or image data.",
		parameters: Type.Object({
			entryId: Type.Optional(Type.String()),
			query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
			role: Type.Optional(
				Type.Union([
					Type.Literal("user"),
					Type.Literal("assistant"),
					Type.Literal("toolResult"),
				]),
			),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 16000 })),
		}),
		async execute(_id, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			return {
				content: [{ type: "text", text: recall(ctx.sessionManager, params) }],
				details: {},
			};
		},
	});
	pi.registerCommand("compact-config", {
		description:
			"Open proper-compact settings, or merge a JSON settings object atomically",
		handler: async (args, ctx) => {
			const signal = lifetime.signal;
			try {
				if (!args.trim()) {
					await settingsMenu(ctx, configPath, signal);
					return;
				}
				const current = await loadConfig(configPath);
				const patch: unknown = JSON.parse(args);
				if (!isRecord(patch))
					throw new CompactError("Settings patch must be an object.");
				await saveConfig(configPath, parseConfig({ ...current, ...patch }));
				notify(
					ctx,
					"proper-compact settings saved; active requests keep their captured settings.",
					"info",
				);
			} catch (error) {
				if (signal.aborted) return;
				if (!(error instanceof SyntaxError) && !(error instanceof CompactError))
					throw error;
				notify(
					ctx,
					error instanceof SyntaxError
						? "Settings must be valid JSON."
						: error.message,
				);
			}
		},
	});
}
