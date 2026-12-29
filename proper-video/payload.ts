import { readFileSync } from "node:fs";
import {
	type ContainerKind,
	mimeTypeForWire,
	type VideoWire,
} from "./media.ts";

export const CONFIG_FILE = "proper-video.json";
export const READ_VIDEO_TOOL = "read_video";
export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_RUN_BYTES = 40 * 1024 * 1024;
export const HARD_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const HARD_MAX_RUN_BYTES = 100 * 1024 * 1024;

const SYNTHETIC_VIDEO_PREFIX = "[Attached video for read_video: ";
const REDACTED_MARKER = "[redacted by proper-video]";
const VIDEO_REF_PATTERN = /\[proper-video:([0-9a-f]{32})\]/gu;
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

export interface VideoConfig {
	enabled: boolean;
	defaults: boolean;
	maxFileBytes: number;
	maxRunBytes: number;
	rules: VideoRule[];
}

export interface PhysicalModel {
	provider: string;
	api: string;
	id: string;
	contextWindow?: number;
}

export interface StagedVideoLookup {
	filename: string;
	container: ContainerKind;
	data: string;
	toolCallId?: string;
}

export interface ResolvedAttachment {
	filename: string;
	mimeType: string;
	data: string;
}

export const DEFAULT_CONFIG: VideoConfig = {
	enabled: true,
	defaults: true,
	maxFileBytes: DEFAULT_MAX_FILE_BYTES,
	maxRunBytes: DEFAULT_MAX_RUN_BYTES,
	rules: [],
};

const BUILTIN_RULES: Readonly<Record<VideoWire, readonly VideoRule[]>> = {
	"google-interactions": [{ models: ["gemini-*"], allow: true }],
	"cliproxyapi-responses": [
		{ models: ["cliproxyapi/glm-5.3-flash*"], allow: true },
	],
};

/** How a model that runs its own tool loop opens a local video itself. */
export interface NativeRoute {
	tool: string;
	options: string;
	/** What the agent's tool drops without saying why, as a prompt rule. */
	limits: string;
}

// Agent bridges expose no request to inject into; their agent reads the file.
const NATIVE_ROUTES: Readonly<
	Record<string, NativeRoute & { rules: readonly VideoRule[] }>
> = {
	"agy-bridge": {
		tool: "read_file",
		options:
			'VideoOptions: FPS, StartTime/EndTime, ContentLayers ["frames","audio"]',
		// Measured on gemini-4-neon, 2026-12-28: 44.4 MiB read, 60.0 MiB did not.
		limits:
			"Read one video window per turn and write down what you see before the next read: only the most recent video read stays visible, so parallel and earlier reads turn into `omitted: unavailable`. A file over about 45 MB returns `omitted: unavailable` at any setting, so trim or transcode it below that first.",
		// agy refuses video on its Claude models.
		rules: [{ models: ["gemini-*"], allow: true }],
	},
};

const ROOT_KEYS = new Set([
	"enabled",
	"defaults",
	"maxFileBytes",
	"maxRunBytes",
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
	const maxRunBytes =
		raw.maxRunBytes === undefined
			? Math.max(DEFAULT_CONFIG.maxRunBytes, maxFileBytes)
			: parseByteLimit(
					raw.maxRunBytes,
					"maxRunBytes",
					HARD_MAX_RUN_BYTES,
					path,
				);
	if (maxFileBytes > maxRunBytes) {
		throw new ConfigError(
			`${path}: "maxFileBytes" (${maxFileBytes}) cannot exceed "maxRunBytes" (${maxRunBytes}).`,
		);
	}
	let rules: VideoRule[] = [];
	if (raw.rules !== undefined) {
		if (!Array.isArray(raw.rules)) {
			throw new ConfigError(`${path}: "rules" must be an array.`);
		}
		rules = raw.rules.map((entry, idx) => parseRule(entry, idx, path));
	}
	return { enabled, defaults, maxFileBytes, maxRunBytes, rules };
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

// @lat: [[proper-video#Route authorization]]
export function resolveVideoRoute(
	model: PhysicalModel | undefined,
	config: VideoConfig,
): VideoWire | undefined {
	if (!config.enabled || !model) return undefined;
	const wire = wireForApi(model.api);
	if (!wire) return undefined;
	return isAllowed(BUILTIN_RULES[wire], model, config) ? wire : undefined;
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

/** Whether `api` is an agent bridge that opens local videos natively instead of receiving HTTP wire payloads. */
export function isNativeRouteApi(api: string): boolean {
	return Object.hasOwn(NATIVE_ROUTES, api);
}

/** The native file tool to point at, for a model whose agent reads video itself. */
// @lat: [[proper-video#Native agent routes]]
export function resolveNativeRoute(
	model: PhysicalModel | undefined,
	config: VideoConfig,
): NativeRoute | undefined {
	if (!config.enabled || !model) return undefined;
	const route = NATIVE_ROUTES[model.api];
	if (!route || !isAllowed(route.rules, model, config)) return undefined;
	return route;
}

export function formatVideoRefMarker(refId: string): string {
	return `[proper-video:${refId}]`;
}

export function extractVideoRefIds(text: string): string[] {
	const ids: string[] = [];
	for (const match of text.matchAll(VIDEO_REF_PATTERN)) {
		const id = match[1];
		if (id && !ids.includes(id)) ids.push(id);
	}
	return ids;
}

export function isGoogleInteractionsPayload(
	payload: Record<string, unknown>,
): boolean {
	if (payload.store !== false || !Array.isArray(payload.input)) return false;
	for (const item of payload.input) {
		if (!isRecord(item)) return false;
		if (
			"role" in item ||
			item.type === "function_call_output" ||
			item.type === "custom_tool_call_output"
		) {
			return false;
		}
	}
	return true;
}

export function isResponsesPayload(payload: Record<string, unknown>): boolean {
	if (payload.store === true || !Array.isArray(payload.input)) return false;
	for (const item of payload.input) {
		if (!isRecord(item)) return false;
		if (item.type === "user_input" || item.type === "function_result") {
			return false;
		}
	}
	return true;
}

function extractInteractionsResultText(result: unknown): {
	text: string;
	alreadyHasVideo: boolean;
} {
	if (typeof result === "string") {
		return { text: result, alreadyHasVideo: false };
	}
	if (!Array.isArray(result)) {
		return { text: "", alreadyHasVideo: false };
	}
	const chunks: string[] = [];
	let alreadyHasVideo = false;
	for (const part of result) {
		if (!isRecord(part)) continue;
		if (part.type === "video") alreadyHasVideo = true;
		if (part.type === "text" && typeof part.text === "string") {
			chunks.push(part.text);
		}
	}
	return { text: chunks.join("\n"), alreadyHasVideo };
}

function extractResponsesOutputText(output: unknown): string {
	if (typeof output === "string") return output;
	if (!Array.isArray(output)) return "";
	const chunks: string[] = [];
	for (const part of output) {
		if (
			isRecord(part) &&
			part.type === "input_text" &&
			typeof part.text === "string"
		) {
			chunks.push(part.text);
		}
	}
	return chunks.join("\n");
}

function isSyntheticVideoUserMessage(item: unknown): boolean {
	if (!isRecord(item) || item.role !== "user" || !Array.isArray(item.content)) {
		return false;
	}
	const first = item.content[0];
	return (
		isRecord(first) &&
		first.type === "input_text" &&
		typeof first.text === "string" &&
		first.text.startsWith(SYNTHETIC_VIDEO_PREFIX) &&
		item.content.some((part) => isRecord(part) && part.type === "input_video")
	);
}

export interface InjectionResult {
	payload: unknown;
	injectedCount: number;
	skippedUnsupportedContainer: string[];
}

function normalizeResponsesIdPart(part: string): string {
	const sanitized = part.replace(/[^a-zA-Z0-9_-]/gu, "_");
	const capped = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
	return capped.replace(/_+$/u, "");
}

function matchesWireToolCallId(
	wireCallId: string,
	stagedToolCallId: string,
): boolean {
	if (wireCallId === stagedToolCallId) return true;
	const prefix = stagedToolCallId.split("|")[0] ?? stagedToolCallId;
	if (wireCallId === prefix) return true;
	if (wireCallId === normalizeResponsesIdPart(stagedToolCallId)) return true;
	return wireCallId === normalizeResponsesIdPart(prefix);
}

function injectGoogleInteractions(
	payload: Record<string, unknown>,
	lookup: (refId: string) => StagedVideoLookup | undefined,
): InjectionResult {
	const steps = payload.input as unknown[];
	const injectedRefs = new Set<string>();
	const skippedUnsupportedContainer: string[] = [];
	let nextSteps: unknown[] | undefined;

	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		if (
			!isRecord(step) ||
			step.type !== "function_result" ||
			step.name !== READ_VIDEO_TOOL ||
			step.is_error === true
		) {
			continue;
		}
		const { text, alreadyHasVideo } = extractInteractionsResultText(
			step.result,
		);
		if (alreadyHasVideo || !text) continue;
		const refIds = extractVideoRefIds(text);
		if (refIds.length === 0) continue;

		const videoParts: Array<{
			type: "video";
			mime_type: string;
			data: string;
		}> = [];
		for (const refId of refIds) {
			if (injectedRefs.has(refId)) continue;
			const staged = lookup(refId);
			if (!staged) continue;
			if (
				staged.toolCallId !== undefined &&
				(typeof step.call_id !== "string" ||
					!matchesWireToolCallId(step.call_id, staged.toolCallId))
			) {
				continue;
			}
			const mimeType = mimeTypeForWire(staged.container, "google-interactions");
			if (!mimeType) {
				skippedUnsupportedContainer.push(staged.filename);
				continue;
			}
			injectedRefs.add(refId);
			videoParts.push({
				type: "video",
				mime_type: mimeType,
				data: staged.data,
			});
		}
		if (videoParts.length === 0) continue;

		const baseParts =
			typeof step.result === "string"
				? step.result.length > 0
					? [{ type: "text", text: step.result }]
					: []
				: Array.isArray(step.result)
					? [...step.result]
					: [];
		nextSteps ??= [...steps];
		nextSteps[i] = { ...step, result: [...baseParts, ...videoParts] };
	}

	if (!nextSteps) {
		return {
			payload,
			injectedCount: 0,
			skippedUnsupportedContainer,
		};
	}
	return {
		payload: { ...payload, input: nextSteps },
		injectedCount: injectedRefs.size,
		skippedUnsupportedContainer,
	};
}

function isResponsesToolOutput(item: unknown): item is Record<string, unknown> {
	return (
		isRecord(item) &&
		(item.type === "function_call_output" ||
			item.type === "custom_tool_call_output")
	);
}

function injectCliproxyResponses(
	payload: Record<string, unknown>,
	lookup: (refId: string) => StagedVideoLookup | undefined,
): InjectionResult {
	const items = payload.input as unknown[];
	const readVideoCallIds = new Set<string>();
	for (const item of items) {
		if (
			isRecord(item) &&
			item.type === "function_call" &&
			item.name === READ_VIDEO_TOOL &&
			typeof item.call_id === "string" &&
			item.call_id.length > 0
		) {
			readVideoCallIds.add(item.call_id);
		}
	}
	if (readVideoCallIds.size === 0) {
		return {
			payload,
			injectedCount: 0,
			skippedUnsupportedContainer: [],
		};
	}

	const injectedRefs = new Set<string>();
	const skippedUnsupportedContainer: string[] = [];
	const nextItems: unknown[] = [];
	let changed = false;

	let i = 0;
	while (i < items.length) {
		const current = items[i];
		if (!isResponsesToolOutput(current)) {
			nextItems.push(current);
			i++;
			continue;
		}
		let runEnd = i;
		while (runEnd < items.length && isResponsesToolOutput(items[runEnd])) {
			nextItems.push(items[runEnd]);
			runEnd++;
		}
		if (isSyntheticVideoUserMessage(items[runEnd])) {
			i = runEnd;
			continue;
		}

		const attachments: ResolvedAttachment[] = [];
		for (let j = i; j < runEnd; j++) {
			const outputItem = items[j];
			if (
				!isRecord(outputItem) ||
				outputItem.type !== "function_call_output" ||
				typeof outputItem.call_id !== "string" ||
				!readVideoCallIds.has(outputItem.call_id)
			) {
				continue;
			}
			const text = extractResponsesOutputText(outputItem.output);
			if (!text) continue;
			for (const refId of extractVideoRefIds(text)) {
				if (injectedRefs.has(refId)) continue;
				const staged = lookup(refId);
				if (!staged) continue;
				if (
					staged.toolCallId !== undefined &&
					!matchesWireToolCallId(outputItem.call_id, staged.toolCallId)
				) {
					continue;
				}
				const mimeType = mimeTypeForWire(
					staged.container,
					"cliproxyapi-responses",
				);
				if (!mimeType) {
					skippedUnsupportedContainer.push(staged.filename);
					continue;
				}
				injectedRefs.add(refId);
				attachments.push({
					filename: staged.filename,
					mimeType,
					data: staged.data,
				});
			}
		}

		if (attachments.length > 0) {
			changed = true;
			const content: Array<
				| { type: "input_text"; text: string }
				| { type: "input_video"; video_url: string }
			> = [];
			for (const attachment of attachments) {
				content.push({
					type: "input_text",
					text: `${SYNTHETIC_VIDEO_PREFIX}${attachment.filename} (${attachment.mimeType})]`,
				});
				content.push({
					type: "input_video",
					video_url: `data:${attachment.mimeType};base64,${attachment.data}`,
				});
			}
			nextItems.push({ role: "user", content });
		}
		i = runEnd;
	}

	if (!changed) {
		return {
			payload,
			injectedCount: 0,
			skippedUnsupportedContainer,
		};
	}
	return {
		payload: { ...payload, input: nextItems },
		injectedCount: injectedRefs.size,
		skippedUnsupportedContainer,
	};
}

// @lat: [[proper-video#Wire payload injection]]
export function injectVideosIntoPayload(
	payload: unknown,
	wire: VideoWire,
	expectedModelId: string,
	lookup: (refId: string) => StagedVideoLookup | undefined,
): InjectionResult {
	if (!isRecord(payload) || payload.model !== expectedModelId) {
		return {
			payload,
			injectedCount: 0,
			skippedUnsupportedContainer: [],
		};
	}
	if (wire === "google-interactions") {
		if (!isGoogleInteractionsPayload(payload)) {
			return {
				payload,
				injectedCount: 0,
				skippedUnsupportedContainer: [],
			};
		}
		return injectGoogleInteractions(payload, lookup);
	}
	if (!isResponsesPayload(payload)) {
		return {
			payload,
			injectedCount: 0,
			skippedUnsupportedContainer: [],
		};
	}
	return injectCliproxyResponses(payload, lookup);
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

function redactJsonValue(
	value: unknown,
	knownSecrets?: Iterable<string>,
): { value: unknown; changed: boolean } {
	if (typeof value === "string") {
		const next = redactVideoDataUrls(value, knownSecrets);
		return { value: next, changed: next !== value };
	}
	if (Array.isArray(value)) {
		let changed = false;
		const next = value.map((item) => {
			const res = redactJsonValue(item, knownSecrets);
			if (res.changed) changed = true;
			return res.value;
		});
		return { value: changed ? next : value, changed };
	}
	if (isRecord(value)) {
		let changed = false;
		const next: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			const res = redactJsonValue(v, knownSecrets);
			if (res.changed) changed = true;
			next[k] = res.value;
		}
		return { value: changed ? next : value, changed };
	}
	return { value, changed: false };
}

export function redactAssistantErrorFields<
	T extends {
		errorMessage?: string;
		diagnostics?: unknown;
	},
>(message: T, knownSecrets?: Iterable<string>): T {
	let changed = false;
	let nextError = message.errorMessage;
	if (typeof nextError === "string" && nextError.length > 0) {
		const scrubbed = redactVideoDataUrls(nextError, knownSecrets);
		if (scrubbed !== nextError) {
			nextError = scrubbed;
			changed = true;
		}
	}
	let nextDiagnostics = message.diagnostics;
	if (Array.isArray(nextDiagnostics) && nextDiagnostics.length > 0) {
		const scrubbed = redactJsonValue(nextDiagnostics, knownSecrets);
		if (scrubbed.changed) {
			nextDiagnostics = scrubbed.value;
			changed = true;
		}
	}
	if (!changed) return message;
	return {
		...message,
		...(nextError !== undefined ? { errorMessage: nextError } : {}),
		...(nextDiagnostics !== undefined ? { diagnostics: nextDiagnostics } : {}),
	};
}
