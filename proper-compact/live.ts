import {
	type AssistantMessage,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type Message,
} from "@earendil-works/pi-ai";
import {
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { CompactError } from "./checkpoint.ts";

type Model = NonNullable<ExtensionContext["model"]>;
type Transcript = Parameters<typeof convertToLlm>[0];

interface Capture {
	messages: Transcript;
	/** Prompt the provider saw. A forced prompt is applied after our hook. */
	systemPrompt: string;
	leafId: string | null;
	/** The provider request built from these messages, and when it was sent. */
	payload?: unknown;
	at: number;
}

export interface LiveRequest {
	model: Model;
	messages: Message[];
	reasoning: AssistantMessage["thinkingLevel"];
	/** Throws unless a built request extends the one Pi sent. */
	verify: (payload: unknown) => void;
}

// Room for the instruction, light reasoning, and the checkpoint itself.
const RESPONSE_ROOM = 10_000;

/**
 * Remembers the last request Pi sent, so a summary can repeat it exactly and
 * append one instruction. The provider then bills the conversation as cached
 * input, and the model sees every message in its original role.
 */
// @lat: [[proper-compact#Live request reuse]]
export class LiveRequests {
	private capture: Capture | undefined;
	/** Models whose replay did not hit the cache in this session. */
	private readonly missed = new Set<string>();
	private readonly pi: ExtensionAPI;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
		pi.on("context_with_system", (event, ctx) => {
			this.capture = {
				messages: event.messages.slice(),
				systemPrompt: ctx.getSystemPrompt(),
				leafId: ctx.sessionManager.getLeafId(),
				at: 0,
			};
		});
		// Cache warming resends the same request, which also renews the cache.
		pi.on("before_provider_request", (event) => {
			if (!this.capture) return;
			this.capture.payload = event.payload;
			this.capture.at = Date.now();
		});
		const forget = () => {
			this.capture = undefined;
		};
		pi.on("session_start", () => {
			forget();
			this.missed.clear();
		});
		pi.on("session_shutdown", forget);
		pi.on("session_compact", forget);
		pi.on("session_tree", forget);
		pi.on("model_select", forget);
	}

	/** The request to repeat, or undefined when a fresh one would be cheaper. */
	prepare(
		ctx: ExtensionContext,
		branch: SessionEntry[],
		tokensBefore: number,
		configured: string | null,
	): LiveRequest | undefined {
		const { capture } = this;
		if (!capture?.payload) return undefined;
		const leaf = branch.findIndex(({ id }) => id === capture.leafId);
		if (leaf < 0) return undefined;
		const captured = new Set(branch.slice(0, leaf + 1).map(({ id }) => id));
		const after = branch.slice(leaf + 1);
		// A compaction or an edit inside the captured request changed the prefix.
		if (
			after.some(
				(entry) =>
					entry.type === "compaction" ||
					(entry.type === "context_edit" && captured.has(entry.targetId)),
			)
		)
			return undefined;
		// The reply, even a failed one, names the model that got the conversation.
		// For a virtual selection that is the physical model holding the cache.
		const reply = after.map(assistantOf).find((message) => message);
		if (!reply) return undefined;
		const { provider, model: id } = reply;
		const target = `${provider}/${id}`;
		const selected = ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
		const model =
			selected === target ? ctx.model : ctx.modelRegistry.find(provider, id);
		if (
			!model ||
			(configured !== null &&
				configured !== selected &&
				configured !== target) ||
			this.missed.has(target)
		)
			return undefined;
		const lastBilled = branch
			.map(assistantOf)
			.findLast(
				(message) =>
					message?.provider === provider &&
					message.model === id &&
					message.usage.totalTokens > 0,
			);
		const lifetime = (model.promptCache?.short ?? 300) * 1000;
		if (
			!lastBilled ||
			lastBilled.usage.cacheRead + lastBilled.usage.cacheWrite === 0 ||
			Date.now() - capture.at >= lifetime ||
			tokensBefore + RESPONSE_ROOM > model.contextWindow
		)
			return undefined;
		const added = new Set(after.map(({ id }) => id));
		const tail = ctx.sessionManager
			.buildSessionProjection()
			.entries.filter(({ sourceEntry }) => added.has(sourceEntry.id))
			.flatMap(({ messages }) => messages);
		// Pi strips blocked images later than our hook. The captured part is
		// verified against the real request; these messages were never sent.
		if (hasImages(tail) && this.imagesBlocked()) return undefined;
		const { payload } = capture;
		return {
			model,
			messages: convertToLlm([
				...withForcedPrompt(capture.messages, capture.systemPrompt),
				...tail,
			]),
			reasoning: lastBilled.thinkingLevel,
			verify: (built) => {
				if (!extendsRequest(built, payload))
					throw new CompactError(
						"The rebuilt request differs from the one Pi sent.",
					);
			},
		};
	}

	/**
	 * Whether a replay was billed as cached. One that was not means later ones
	 * on this model would cost full price too, so they stop for the session.
	 */
	observe(model: Model, usage: AssistantMessage["usage"]): boolean {
		const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
		if (prompt === 0) return false;
		const cached = usage.cacheRead >= prompt / 2;
		if (!cached) this.missed.add(`${model.provider}/${model.id}`);
		return cached;
	}

	// Hosts without the settings API count as blocking.
	private imagesBlocked(): boolean {
		const settings = this.pi.getSettings?.();
		return !settings || settings.images?.blockImages === true;
	}
}

function assistantOf(entry: SessionEntry): AssistantMessage | undefined {
	return entry.type === "message" && entry.message.role === "assistant"
		? entry.message
		: undefined;
}

// Pi replaces the leading system message when an extension forces a prompt,
// after context hooks ran. Repeat that step or the prefix differs.
function withForcedPrompt(messages: Transcript, prompt: string): Transcript {
	const system = messages.filter((message) => message.role === "system");
	if (!system.length || getCurrentSystemPrompt(system) === prompt)
		return messages;
	const current = getCurrentSystemMessage(system);
	return [
		{
			role: "system",
			content: prompt,
			...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
			timestamp: current?.timestamp ?? 0,
		},
		...messages.filter((message) => message.role !== "system"),
	];
}

function hasImages(messages: Transcript): boolean {
	return messages.some(
		(message) =>
			"content" in message &&
			Array.isArray(message.content) &&
			message.content.some((block) => block.type === "image"),
	);
}

type Payload = Record<string, unknown>;
const CONVERSATION_KEYS = ["input", "messages", "contents"];
const SETUP_KEYS = ["system", "instructions", "tools", "toolConfig", "config"];

/**
 * Whether `built` carries the same setup as `sent` and starts with its whole
 * conversation. Other extensions, image settings, and Pi itself can change a
 * request after our hook. Any such difference would miss the cache, and could
 * send something that was deliberately removed.
 */
function extendsRequest(built: unknown, sent: unknown): boolean {
	const ours = built as Payload | undefined;
	const live = sent as Payload | undefined;
	const key = CONVERSATION_KEYS.find(
		(name) => Array.isArray(ours?.[name]) && Array.isArray(live?.[name]),
	);
	if (!key || !ours || !live) return false;
	const after = ours[key] as unknown[];
	const before = live[key] as unknown[];
	return (
		SETUP_KEYS.every(
			(name) => canonical(ours[name]) === canonical(live[name]),
		) &&
		before.length < after.length &&
		before.every((item, index) => canonical(item) === canonical(after[index]))
	);
}

// Cache markers move to the newest message on every request, and marking a
// plain string turns it into a one-item list. Neither changes the content.
function canonical(value: unknown): string | undefined {
	return JSON.stringify(value, (_key, item: unknown) => {
		if (Array.isArray(item)) {
			const items = item.filter(
				(part) => !(isObject(part) && "cachePoint" in part),
			);
			const [only] = items;
			return items.length === 1 && isObject(only) && only.type === "text"
				? only.text
				: items;
		}
		if (!isObject(item) || !("cache_control" in item)) return item;
		const { cache_control: _marker, ...rest } = item;
		return rest;
	});
}

function isObject(value: unknown): value is Payload {
	return typeof value === "object" && value !== null;
}

// A different effort can invalidate the cached conversation, as it does on
// Claude, so change it only where the model takes it as part of the input.
export function liveReasoning(
	request: LiveRequest,
	configured: AssistantMessage["thinkingLevel"] | null,
): AssistantMessage["thinkingLevel"] {
	const compat = request.model.compat as
		| { supportsMidConvoEffort?: boolean }
		| undefined;
	return configured !== null && compat?.supportsMidConvoEffort === true
		? configured
		: request.reasoning;
}
