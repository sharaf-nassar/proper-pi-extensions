import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { installWrapper } from "./host-interop.ts";

const OMITTED_IMAGE_TEXT = "[image omitted after its original user turn]";

type ReplayModel = { provider: string; api: string; id: string };
type ContextMessage = {
	role: string;
	content?: unknown;
	provider?: string;
	api?: string;
	model?: string;
	stopReason?: string;
};

// ctx.model can be virtual. Observe the physical route Pi already chose for
// this request, never route twice or assume the previous provider will win.
export function observeRequestModels(session: unknown) {
	const agent = (session as AgentSession | undefined)?.agent;
	const prepare = agent?.prepareRequest;
	if (!agent || !prepare) return undefined;
	const models = new WeakMap<AbortSignal, ReplayModel>();
	const track: typeof prepare = async function (
		this: unknown,
		request,
		signal,
	) {
		const result = await prepare.call(this, request, signal);
		if (signal) models.set(signal, result?.model ?? request.model);
		return result ?? undefined;
	};
	return { models, dispose: installWrapper(agent, "prepareRequest", track) };
}

function isImagePart(value: unknown): value is { type: "image" } {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { type?: unknown }).type === "image"
	);
}

function hasReplayData(part: unknown, api: string): boolean {
	if (!part || typeof part !== "object" || !("type" in part)) return false;
	// Google puts thought signatures on text too. Responses uses this field for message IDs.
	if (part.type === "text")
		return (
			(api === "google-generative-ai" || api === "google-vertex") &&
			"textSignature" in part &&
			!!part.textSignature
		);
	if (part.type === "thinking")
		return (
			("thinkingSignature" in part && !!part.thinkingSignature) ||
			("redacted" in part && part.redacted === true)
		);
	return (
		part.type === "toolCall" &&
		"thoughtSignature" in part &&
		!!part.thoughtSignature
	);
}

// @lat: [[lat.md/proper-base/lifecycle#Prompt history lifecycle#Model image context]]
export function omitPriorTurnImages<T extends ContextMessage>(
	messages: T[],
	model?: ReplayModel,
): T[] {
	let next: T[] | undefined;
	// Scan backwards: keep the active turn and the prefix seen by each signed
	// response. A later user turn must never resurrect an already omitted image.
	let keep = true;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!message) continue;
		const { content } = message;
		if (!keep && Array.isArray(content)) {
			if (
				model &&
				message.role === "assistant" &&
				message.provider === model.provider &&
				message.api === model.api &&
				message.model === model.id &&
				message.stopReason !== "error" &&
				message.stopReason !== "aborted" &&
				content.some((part) => hasReplayData(part, model.api))
			)
				keep = true;
			else if (content.some(isImagePart)) {
				next ??= [...messages];
				next[i] = {
					...message,
					content: content.map((part) =>
						isImagePart(part)
							? { type: "text", text: OMITTED_IMAGE_TEXT }
							: part,
					),
				};
			}
		}
		if (message.role === "user") keep = false;
	}
	return next ?? messages;
}
