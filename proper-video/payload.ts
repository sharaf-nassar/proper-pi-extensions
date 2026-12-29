import { readFileSync } from "node:fs";
import type { VideoWire } from "./media.ts";

export const CONFIG_FILE = "proper-video.json";
export const READ_VIDEO_TOOL = "read_video";
export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const HARD_MAX_FILE_BYTES = 100 * 1024 * 1024;

const REDACTED_MARKER = "[redacted by proper-video]";
// Bounded short prefix matchers only: base64 runs are scanned linearly in O(1) stack.
const DATA_VIDEO_PREFIX = /data:video\/[a-z0-9.+-]+;base64,/giu;
const JSON_DATA_KEY_PREFIX = /\\?"data\\?"\s*:\s*\\?"/gu;
const VIDEO_CONTEXT_HINT = /video/iu;
const KNOWN_TRUNCATION_PREFIX = 48;

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

export interface VideoRule {
	models: string[];
	allow: boolean;
}

export interface ModelRef {
	provider: string;
	id: string;
}

export interface VideoConfig {
	enabled: boolean;
	defaults: boolean;
	/** The model that watches every video; unset picks one, see pickVideoModel. */
	model?: ModelRef;
	maxFileBytes: number;
	rules: VideoRule[];
}

export interface PhysicalModel {
	provider: string;
	api: string;
	id: string;
}

export const DEFAULT_CONFIG: VideoConfig = {
	enabled: true,
	defaults: true,
	maxFileBytes: DEFAULT_MAX_FILE_BYTES,
	rules: [],
};

const BUILTIN_RULES: Readonly<Record<VideoWire, readonly VideoRule[]>> = {
	"google-interactions": [{ models: ["gemini-*"], allow: true }],
	"cliproxyapi-responses": [
		{ models: ["cliproxyapi/glm-5.3-flash*"], allow: true },
	],
};

/** A model served by another agent, which opens the video with its own file tool. */
export interface AgentRoute {
	/** The Pi package that provides the model; a worker loads nothing else. */
	package: string;
	tool: string;
	options: string;
	/** Largest file the agent's tool plays; a larger one comes back omitted with no reason. */
	maxFileBytes: number;
	/** How to pace reads so the video stays visible. */
	limits: string;
}

// Pi builds no request for these apis, so there is nothing to attach bytes to.
const AGENT_ROUTES: Readonly<
	Record<string, AgentRoute & { rules: readonly VideoRule[] }>
> = {
	"agy-bridge": {
		package: "pi-antigravity-bridge",
		tool: "read_file",
		options:
			'VideoOptions: FPS up to 24 (default 1), StartTime/EndTime in ms (default the first 60 frames, at most 600 frames per call), MediaResolution "low", "medium" or "high" (default "low"), ContentLayers from "frames", "audio", "transcript"',
		// Measured on agy 1.6.5, 2026-12-28: 50,150,000 bytes played, 50,600,000 did not.
		maxFileBytes: 48 * 1024 * 1024,
		limits:
			'Read one video window per turn and note what you see before the next read: only the most recent video read stays visible, so parallel and earlier reads turn into `omitted: unavailable`. Always keep "frames" in ContentLayers and add "audio" or "transcript" to it when sound matters: a read without "frames" comes back empty or fails the whole request.',
		// agy refuses video on its Claude models.
		rules: [{ models: ["gemini-*"], allow: true }],
	},
};

const ROOT_KEYS = new Set([
	"enabled",
	"defaults",
	"model",
	"maxFileBytes",
	"rules",
]);
const RULE_KEYS = new Set(["models", "allow"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegex(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function matchesModelPattern(
	pattern: string,
	provider: string,
	modelId: string,
): boolean {
	const raw = pattern.startsWith("!") ? pattern.slice(1) : pattern;
	const source = `^${raw.split("*").map(escapeRegex).join(".*")}$`;
	const regex = new RegExp(source, "iu");
	return regex.test(`${provider}/${modelId}`) || regex.test(modelId);
}

export function selectsModel(
	patterns: readonly string[],
	provider: string,
	modelId: string,
): boolean {
	let included = false;
	for (const pattern of patterns) {
		if (pattern.startsWith("!")) {
			if (matchesModelPattern(pattern, provider, modelId)) return false;
		} else if (matchesModelPattern(pattern, provider, modelId)) {
			included = true;
		}
	}
	return included;
}

function parseByteLimit(
	value: unknown,
	field: string,
	ceiling: number,
	path: string,
): number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value <= 0 ||
		value > ceiling
	) {
		throw new ConfigError(
			`${path}: "${field}" must be a positive integer up to ${ceiling}.`,
		);
	}
	return value;
}

function parseRule(value: unknown, index: number, path: string): VideoRule {
	const location = `${path}: rules[${index}]`;
	if (!isRecord(value)) {
		throw new ConfigError(`${location} must be an object.`);
	}
	for (const key of Object.keys(value)) {
		if (!RULE_KEYS.has(key)) {
			throw new ConfigError(`${location}: unknown key "${key}".`);
		}
	}
	if (typeof value.allow !== "boolean") {
		throw new ConfigError(`${location}: "allow" must be a boolean.`);
	}
	if (!Array.isArray(value.models) || value.models.length === 0) {
		throw new ConfigError(
			`${location}: "models" must be a non-empty array of model patterns.`,
		);
	}
	const models: string[] = [];
	let hasPositive = false;
	for (const entry of value.models) {
		if (typeof entry !== "string") {
			throw new ConfigError(`${location}: model patterns must be strings.`);
		}
		const trimmed = entry.trim();
		if (!trimmed || trimmed === "!" || /\s/u.test(trimmed)) {
			throw new ConfigError(`${location}: invalid model pattern "${entry}".`);
		}
		if (!trimmed.startsWith("!")) hasPositive = true;
		models.push(trimmed);
	}
	if (!hasPositive) {
		throw new ConfigError(
			`${location}: "models" must include at least one non-exclusion pattern.`,
		);
	}
	return { models, allow: value.allow };
}

function parseModelRef(value: unknown, path: string): ModelRef {
	const slash = typeof value === "string" ? value.indexOf("/") : -1;
	if (
		typeof value !== "string" ||
		/\s/u.test(value) ||
		slash <= 0 ||
		slash === value.length - 1
	) {
		throw new ConfigError(
			`${path}: "model" must be a "provider/model-id" string.`,
		);
	}
	return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

export function parseConfig(raw: unknown, path = CONFIG_FILE): VideoConfig {
	if (!isRecord(raw)) {
		throw new ConfigError(`${path}: configuration root must be a JSON object.`);
	}
	for (const key of Object.keys(raw)) {
		if (!ROOT_KEYS.has(key)) {
			throw new ConfigError(`${path}: unknown key "${key}".`);
		}
	}
	const enabled =
		raw.enabled === undefined
			? DEFAULT_CONFIG.enabled
			: typeof raw.enabled === "boolean"
				? raw.enabled
				: (() => {
						throw new ConfigError(`${path}: "enabled" must be a boolean.`);
					})();
	const defaults =
		raw.defaults === undefined
			? DEFAULT_CONFIG.defaults
			: typeof raw.defaults === "boolean"
				? raw.defaults
				: (() => {
						throw new ConfigError(`${path}: "defaults" must be a boolean.`);
					})();
	const maxFileBytes =
		raw.maxFileBytes === undefined
			? DEFAULT_CONFIG.maxFileBytes
			: parseByteLimit(
					raw.maxFileBytes,
					"maxFileBytes",
					HARD_MAX_FILE_BYTES,
					path,
				);
	let rules: VideoRule[] = [];
	if (raw.rules !== undefined) {
		if (!Array.isArray(raw.rules)) {
			throw new ConfigError(`${path}: "rules" must be an array.`);
		}
		rules = raw.rules.map((entry, idx) => parseRule(entry, idx, path));
	}
	return {
		enabled,
		defaults,
		...(raw.model !== undefined
			? { model: parseModelRef(raw.model, path) }
			: {}),
		maxFileBytes,
		rules,
	};
}

// @lat: [[proper-video#Configuration]]
export function loadConfig(configPath: string): VideoConfig {
	let text: string;
	try {
		text = readFileSync(configPath, "utf8");
	} catch (error) {
		const code =
			typeof error === "object" && error !== null && "code" in error
				? (error as { code?: unknown }).code
				: undefined;
		if (code === "ENOENT") return DEFAULT_CONFIG;
		const detail = error instanceof Error ? error.message : String(error);
		throw new ConfigError(
			`${configPath}: cannot read configuration (${detail}).`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new ConfigError(`${configPath}: invalid JSON (${detail}).`);
	}
	return parseConfig(parsed, configPath);
}

export function wireForApi(api: string): VideoWire | undefined {
	if (api === "google-interactions") return "google-interactions";
	if (api === "cliproxyapi-codex-responses") return "cliproxyapi-responses";
	return undefined;
}

function isAllowed(
	builtin: readonly VideoRule[],
	model: PhysicalModel,
	config: VideoConfig,
): boolean {
	const rules = config.defaults ? [...builtin, ...config.rules] : config.rules;
	let allowed = false;
	for (const rule of rules) {
		if (selectsModel(rule.models, model.provider, model.id)) {
			allowed = rule.allow;
		}
	}
	return allowed;
}

export type VideoRoute =
	| { kind: "wire"; wire: VideoWire }
	| { kind: "agent"; agent: AgentRoute };

/** How `model` can be shown a video, or undefined when it cannot watch one. */
// @lat: [[proper-video#Video routes]]
export function resolveVideoRoute(
	model: PhysicalModel | undefined,
	config: VideoConfig,
): VideoRoute | undefined {
	if (!config.enabled || !model) return undefined;
	const wire = wireForApi(model.api);
	if (wire) {
		return isAllowed(BUILTIN_RULES[wire], model, config)
			? { kind: "wire", wire }
			: undefined;
	}
	const agent = AGENT_ROUTES[model.api];
	return agent && isAllowed(agent.rules, model, config)
		? { kind: "agent", agent }
		: undefined;
}

type Part = Record<string, unknown>;

function withVideoOnLastUserItem(
	payload: Record<string, unknown>,
	isUser: (item: Part) => boolean,
	textPart: (text: string) => Part,
	videoPart: Part,
): Record<string, unknown> | undefined {
	const items = payload.input;
	if (!Array.isArray(items)) return undefined;
	const index = items.findLastIndex((item) => isRecord(item) && isUser(item));
	if (index === -1) return undefined;
	const item = items[index] as Part;
	const content =
		typeof item.content === "string"
			? [textPart(item.content)]
			: Array.isArray(item.content)
				? item.content
				: undefined;
	if (!content) return undefined;
	const input = [...items];
	input[index] = { ...item, content: [...content, videoPart] };
	return { ...payload, input };
}

/**
 * A copy of the provider payload with the video added to its last user message, or
 * undefined when the payload is not the shape this wire serializes.
 */
// @lat: [[proper-video#Wire requests]]
export function attachVideoToPayload(
	payload: unknown,
	wire: VideoWire,
	video: { mimeType: string; data: string },
): Record<string, unknown> | undefined {
	if (!isRecord(payload)) return undefined;
	if (wire === "google-interactions") {
		return withVideoOnLastUserItem(
			payload,
			(item) => item.type === "user_input",
			(text) => ({ type: "text", text }),
			{ type: "video", mime_type: video.mimeType, data: video.data },
		);
	}
	return withVideoOnLastUserItem(
		payload,
		(item) => item.role === "user",
		(text) => ({ type: "input_text", text }),
		{
			type: "input_video",
			video_url: `data:${video.mimeType};base64,${video.data}`,
		},
	);
}

function isBase64CharCode(code: number): boolean {
	return (
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		(code >= 48 && code <= 57) || // 0-9
		code === 43 || // +
		code === 47 || // /
		code === 61 // =
	);
}

function scanBase64End(text: string, start: number): number {
	let pos = start;
	while (pos < text.length && isBase64CharCode(text.charCodeAt(pos))) {
		pos++;
	}
	return pos;
}

function redactKnownPrefixes(
	input: string,
	knownSecrets?: Iterable<string>,
): string {
	if (!knownSecrets) return input;
	let text = input;
	for (const secret of knownSecrets) {
		if (secret.length < 16) continue;
		if (text.includes(secret)) {
			text = text.replaceAll(secret, REDACTED_MARKER);
		}
		if (secret.length >= KNOWN_TRUNCATION_PREFIX) {
			const prefix = secret.slice(0, KNOWN_TRUNCATION_PREFIX);
			let searchFrom = 0;
			let firstIdx = text.indexOf(prefix, searchFrom);
			if (firstIdx === -1) continue;
			const parts: string[] = [];
			while (firstIdx !== -1) {
				parts.push(text.slice(searchFrom, firstIdx), REDACTED_MARKER);
				searchFrom = scanBase64End(text, firstIdx + prefix.length);
				firstIdx = text.indexOf(prefix, searchFrom);
			}
			parts.push(text.slice(searchFrom));
			text = parts.join("");
		}
	}
	return text;
}

function redactByLinearPrefix(
	text: string,
	prefixPattern: RegExp,
	minBase64Length: number,
	contextApproves?: (matchStart: number, base64End: number) => boolean,
): string {
	prefixPattern.lastIndex = 0;
	let match = prefixPattern.exec(text);
	if (!match) return text;
	const parts: string[] = [];
	let cursor = 0;
	while (match !== null) {
		const b64Start = match.index + match[0].length;
		if (b64Start < cursor) {
			match = prefixPattern.exec(text);
			continue;
		}
		const b64End = scanBase64End(text, b64Start);
		if (
			b64End - b64Start >= minBase64Length &&
			(!contextApproves || contextApproves(match.index, b64End))
		) {
			parts.push(text.slice(cursor, b64Start), REDACTED_MARKER);
			cursor = b64End;
			prefixPattern.lastIndex = b64End;
		}
		match = prefixPattern.exec(text);
	}
	if (cursor === 0) return text;
	parts.push(text.slice(cursor));
	return parts.join("");
}

export function redactVideoDataUrls(
	input: string,
	knownSecrets?: Iterable<string>,
): string {
	if (!input) return input;
	let text = redactKnownPrefixes(input, knownSecrets);
	text = redactByLinearPrefix(text, DATA_VIDEO_PREFIX, 16);
	text = redactByLinearPrefix(
		text,
		JSON_DATA_KEY_PREFIX,
		32,
		(matchStart, b64End) => {
			const before = text.slice(Math.max(0, matchStart - 512), matchStart);
			const after = text.slice(b64End, Math.min(text.length, b64End + 512));
			return VIDEO_CONTEXT_HINT.test(before) || VIDEO_CONTEXT_HINT.test(after);
		},
	);
	return text;
}
