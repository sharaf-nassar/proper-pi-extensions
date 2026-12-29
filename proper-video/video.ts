import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	formatBytes,
	formatDuration,
	inspectVideoFile,
	isVideoPath,
	loadVideoFile,
	VideoReadError,
} from "./media.ts";
import {
	type AgentRoute,
	attachVideoToPayload,
	CONFIG_FILE,
	ConfigError,
	loadConfig,
	READ_VIDEO_TOOL,
	redactVideoDataUrls,
	resolveVideoRoute,
	type VideoConfig,
	type VideoRoute,
} from "./payload.ts";

export type VideoToolDetails = {
	path: string;
	model: string;
	bytes: number;
	durationSeconds: number | null;
} | null;

type RegistryModel = NonNullable<ExtensionContext["model"]>;

const WIRE_SYSTEM_PROMPT =
	"You answer one question about the attached video. Answer only from what you see and hear in it, and say so when something is not visible or audible.";

function agentSystemPrompt(route: AgentRoute): string {
	return `You answer one question about one local video file. Watch it with your native ${route.tool} tool, which plays a real filesystem path as video (${route.options}). ${route.limits} Read as many windows as the question needs, at a frame rate and resolution that fit it. Answer only from what you saw and heard, and say so when something is not visible or audible. Do not run commands or change files.`;
}

/** One question for a model that opens the video itself, run outside this session. */
export interface WorkerRequest {
	/** Name of the Pi package that provides the model; the worker loads only this. */
	package: string;
	model: string;
	cwd: string;
	systemPrompt: string;
	prompt: string;
	signal?: AbortSignal;
}

export interface WorkerAnswer {
	text: string;
	usage?: Usage;
}

export type WorkerRunner = (request: WorkerRequest) => Promise<WorkerAnswer>;

/** The loaded package's path, in a form `pi -e` accepts. */
function findPackagePath(pi: ExtensionAPI, name: string): string | undefined {
	for (const { sourceInfo } of [...pi.getCommands(), ...pi.getAllTools()]) {
		if (sourceInfo.source.includes(name) || sourceInfo.path.includes(name)) {
			return sourceInfo.baseDir ?? sourceInfo.path;
		}
	}
	return undefined;
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	return script && existsSync(script)
		? { command: process.execPath, args: [script, ...args] }
		: { command: "pi", args };
}

function addUsage(total: Usage | undefined, next: Usage): Usage {
	if (!total) return next;
	return {
		...total,
		input: total.input + next.input,
		output: total.output + next.output,
		cacheRead: total.cacheRead + next.cacheRead,
		cacheWrite: total.cacheWrite + next.cacheWrite,
		totalTokens: total.totalTokens + next.totalTokens,
	};
}

/**
 * Runs the question in a child Pi that loads only the model's own package. A separate process is
 * required: an agent bridge runs one turn at a time, and the session's turn is the one waiting on
 * this tool call.
 */
// @lat: [[proper-video#Agent workers]]
export const piWorker =
	(pi: ExtensionAPI): WorkerRunner =>
	(request) =>
		new Promise((resolve, reject) => {
			const extension = findPackagePath(pi, request.package);
			if (!extension) {
				reject(
					new VideoReadError(
						`Cannot find the loaded ${request.package} package that provides ${request.model}.`,
					),
				);
				return;
			}
			const { command, args } = piInvocation([
				"-p",
				"--mode",
				"json",
				"--no-session",
				"--no-extensions",
				"-e",
				extension,
				"--no-tools",
				"--no-skills",
				"--no-context-files",
				"--no-prompt-templates",
				"--no-themes",
				"--model",
				request.model,
				"--system-prompt",
				request.systemPrompt,
				request.prompt,
			]);
			const child = spawn(command, args, {
				cwd: request.cwd,
				stdio: ["ignore", "pipe", "pipe"],
				...(request.signal ? { signal: request.signal } : {}),
			});
			let pending = "";
			let stderr = "";
			let last: AssistantMessage | undefined;
			let usage: Usage | undefined;
			const readLine = (line: string) => {
				if (!line.startsWith("{")) return;
				let event: { type?: string; message?: AssistantMessage };
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				if (event.type !== "message_end" || event.message?.role !== "assistant")
					return;
				last = event.message;
				if (last.usage) usage = addUsage(usage, last.usage);
			};
			child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
				const lines = (pending + chunk).split("\n");
				pending = lines.pop() ?? "";
				for (const line of lines) readLine(line);
			});
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
				stderr = (stderr + chunk).slice(-2000);
			});
			child.on("error", (error) =>
				reject(
					request.signal?.aborted
						? new VideoReadError("Video question cancelled.")
						: new VideoReadError(`Cannot start a Pi worker: ${error.message}`),
				),
			);
			child.on("close", (code) => {
				readLine(pending);
				const text =
					last?.content
						.flatMap((part) => (part.type === "text" ? [part.text] : []))
						.join("\n")
						.trim() ?? "";
				if (last?.stopReason === "stop" && text) {
					resolve({ text, ...(usage ? { usage } : {}) });
					return;
				}
				const reason =
					last?.errorMessage ||
					stderr.trim().split("\n").at(-1) ||
					`the worker exited with code ${code} and no answer`;
				reject(
					new VideoReadError(`${request.model} did not answer: ${reason}`),
				);
			});
		});

function isMediaBlocked(pi: ExtensionAPI): boolean {
	const images = pi.getSettings?.().images;
	return images?.blockImages === true;
}

function describeVideo(video: {
	filename: string;
	container: string;
	rawBytes: number;
	durationSeconds: number | undefined;
}): string {
	const parts = [video.container.toUpperCase(), formatBytes(video.rawBytes)];
	if (video.durationSeconds !== undefined) {
		parts.push(`~${formatDuration(video.durationSeconds)}`);
	}
	return `${video.filename} (${parts.join(", ")})`;
}

export interface VideoModelChoice {
	model: RegistryModel;
	route: VideoRoute;
}

/**
 * The model that watches videos: the configured one, else the session's own model when it can
 * watch video, else the first model Pi has that can, agent routes first because they choose
 * their own time windows and frame rate. A string is the reason there is none.
 */
// @lat: [[proper-video#Video model]]
export function pickVideoModel(
	ctx: ExtensionContext,
	config: VideoConfig,
): VideoModelChoice | string {
	if (config.model) {
		const label = `${config.model.provider}/${config.model.id}`;
		const model = ctx.modelRegistry.find(
			config.model.provider,
			config.model.id,
		);
		if (!model) {
			return `${CONFIG_FILE} names the video model ${label}, which Pi does not have.`;
		}
		const route = resolveVideoRoute(model, config);
		return route
			? { model, route }
			: `${CONFIG_FILE} names the video model ${label}, which proper-video cannot show a video to.`;
	}
	const routed = [
		...(ctx.model ? [ctx.model] : []),
		...ctx.modelRegistry.getAvailable(),
	].flatMap((model) => {
		const route = resolveVideoRoute(model, config);
		return route ? [{ model, route }] : [];
	});
	const choice =
		routed[0]?.model === ctx.model
			? routed[0]
			: (routed.find(({ route }) => route.kind === "agent") ?? routed[0]);
	if (choice) return choice;
	return `No video-capable model is available. Add one to Pi, or name one as "model" in ${CONFIG_FILE}.`;
}

const readVideoParameters = Type.Object({
	path: Type.String({
		description: "Path to the local video file (MP4, MOV, WebM, or MKV)",
	}),
	prompt: Type.String({
		description:
			"What to find out from the video. Each call is answered on its own, so include everything the answer needs: the question, any time range, and the level of detail wanted.",
	}),
});

// @lat: [[proper-video#Architectural boundary]]
export default function properVideo(
	pi: ExtensionAPI,
	configPath = join(getAgentDir(), CONFIG_FILE),
	runWorker: WorkerRunner = piWorker(pi),
): void {
	const reportedErrors = new Set<string>();

	const readConfig = (
		ctx: ExtensionContext | undefined,
	): VideoConfig | undefined => {
		try {
			return loadConfig(configPath);
		} catch (error) {
			if (!(error instanceof ConfigError)) throw error;
			const message = `proper-video: ${error.message}`;
			if (!reportedErrors.has(message)) {
				reportedErrors.add(message);
				ctx?.ui?.notify?.(message, "error");
			}
			return undefined;
		}
	};

	/** Why read_video cannot run right now, or undefined when it can. */
	const unavailable = (ctx: ExtensionContext): string | undefined => {
		if (isMediaBlocked(pi)) {
			return "media attachments are disabled by settings (images.blockImages)";
		}
		const config = readConfig(ctx);
		if (!config) return `${CONFIG_FILE} is invalid`;
		if (!config.enabled) return "proper-video is disabled";
		return undefined;
	};

	// @lat: [[proper-video#Wire requests]]
	const askOverWire = async (
		ctx: ExtensionContext,
		choice: VideoModelChoice & { route: { kind: "wire" } },
		rawPath: string,
		prompt: string,
		maxFileBytes: number,
		signal: AbortSignal | undefined,
	) => {
		const video = await loadVideoFile({
			rawPath,
			cwd: ctx.cwd || process.cwd(),
			wire: choice.route.wire,
			maxFileBytes,
			...(signal ? { signal } : {}),
		});
		const response = await ctx.modelRegistry.complete(
			choice.model,
			{
				messages: [
					{
						role: "system",
						content: WIRE_SYSTEM_PROMPT,
						timestamp: Date.now(),
					},
					{ role: "user", content: prompt, timestamp: Date.now() },
				],
			},
			{
				...(signal ? { signal } : {}),
				// A side request must not replace the session's own conversation state.
				disableContinuation: true,
				onPayload: (payload: unknown) => {
					const next = attachVideoToPayload(payload, choice.route.wire, video);
					// Sending the question without the video would get a made-up answer.
					if (!next) {
						throw new VideoReadError(
							`The ${choice.route.wire} request has a shape proper-video does not know, so the video was not sent.`,
						);
					}
					return next;
				},
			},
		);
		const text = response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
		if (response.stopReason !== "stop" || !text) {
			throw new VideoReadError(
				`${choice.model.provider}/${choice.model.id} did not answer: ${redactVideoDataUrls(response.errorMessage || response.stopReason, [video.data])}`,
			);
		}
		return { video, text, usage: response.usage };
	};

	const askAgent = async (
		ctx: ExtensionContext,
		choice: VideoModelChoice & { route: { kind: "agent" } },
		rawPath: string,
		prompt: string,
		signal: AbortSignal | undefined,
	) => {
		const { agent } = choice.route;
		const cwd = ctx.cwd || process.cwd();
		const video = await inspectVideoFile(rawPath, cwd, signal);
		if (video.rawBytes > agent.maxFileBytes) {
			throw new VideoReadError(
				`Video "${video.filename}" is ${formatBytes(video.rawBytes)}, over the ${formatBytes(agent.maxFileBytes)} that ${choice.model.provider}/${choice.model.id} can open. Cut it into parts or re-encode it below that size, then call ${READ_VIDEO_TOOL} on the result.`,
			);
		}
		const answer = await runWorker({
			package: agent.package,
			model: `${choice.model.provider}/${choice.model.id}`,
			cwd,
			systemPrompt: agentSystemPrompt(agent),
			prompt: `Video: ${video.resolvedPath} (${describeVideo(video)})\n\n${prompt}`,
			...(signal ? { signal } : {}),
		});
		return { video, ...answer };
	};

	pi.registerTool({
		name: READ_VIDEO_TOOL,
		label: READ_VIDEO_TOOL,
		description:
			"Ask a video-capable model about a local video file (MP4, MOV, WebM, or MKV). It watches the video, including motion, timing, and audio, and returns its answer as text. Works whatever model is running this session.",
		promptSnippet:
			"Ask a video-capable model anything about a local video file",
		promptGuidelines: [
			`Use ${READ_VIDEO_TOOL} for local video files (.mp4, .mov, .webm, .mkv), not read or frame extraction. Give it the path and a prompt saying what to find out; a separate video model watches the file and answers in text, and each call starts fresh.`,
		],
		parameters: readVideoParameters,
		exposure: "model-only",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const blocked = unavailable(ctx);
			if (blocked) throw new VideoReadError(`Video not read: ${blocked}.`);
			const config = loadConfig(configPath);
			const choice = pickVideoModel(ctx, config);
			if (typeof choice === "string") throw new VideoReadError(choice);
			const label = `${choice.model.provider}/${choice.model.id}`;
			onUpdate?.({
				content: [{ type: "text", text: `Asking ${label}...` }],
				details: null,
			});
			const { video, text, usage } =
				choice.route.kind === "wire"
					? await askOverWire(
							ctx,
							{ model: choice.model, route: choice.route },
							params.path,
							params.prompt,
							config.maxFileBytes,
							signal,
						)
					: await askAgent(
							ctx,
							{ model: choice.model, route: choice.route },
							params.path,
							params.prompt,
							signal,
						);
			if (usage) {
				// No session message carries this spend; losing the record must not lose the answer.
				try {
					pi.appendUsage({
						kind: "video",
						provider: choice.model.provider,
						model: choice.model.id,
						usage,
					});
				} catch {}
			}
			const details: VideoToolDetails = {
				path: video.resolvedPath,
				model: label,
				bytes: video.rawBytes,
				durationSeconds: video.durationSeconds ?? null,
			};
			return {
				content: [
					{
						type: "text",
						text: `${label} watched ${describeVideo(video)} and answered:\n\n${text}`,
					},
				],
				details,
			};
		},
	});

	// @lat: [[proper-video#Guards]]
	pi.on("tool_call", (event, ctx) => {
		if (!isToolCallEventType("read", event)) return;
		if (!isVideoPath(event.input.path)) return;
		const active = pi.getActiveTools?.() ?? [];
		if (!active.includes(READ_VIDEO_TOOL)) return;
		const config = readConfig(ctx);
		if (config && !config.enabled) return;
		const blocked = unavailable(ctx);
		return {
			block: true,
			reason: `Video files cannot be read as text with read. ${blocked ? `${blocked[0]?.toUpperCase()}${blocked.slice(1)}.` : `Call ${READ_VIDEO_TOOL} with a prompt instead.`}`,
		};
	});

	// The prompt must not advertise a tool that can only refuse.
	pi.on("before_agent_start", (event, ctx) => {
		const config = isMediaBlocked(pi) ? undefined : readConfig(ctx);
		if (config?.enabled && typeof pickVideoModel(ctx, config) !== "string") {
			return;
		}
		const { toolSnippets, toolGuidelines } = event.systemPromptOptions;
		// Blank, not deleted: Pi merges its base lines back over deleted keys before each later turn.
		toolSnippets[READ_VIDEO_TOOL] = "";
		toolGuidelines[READ_VIDEO_TOOL] = [];
	});
}
