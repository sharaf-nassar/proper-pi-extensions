import { isDeepStrictEqual } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	convertToLlm,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";

type AgentMessage =
	SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];
type Session = ExtensionContext["sessionManager"];

const RECALL_TOOL = "compact_recall";

export function bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

// An index between the halves of a surrogate pair moves back to the pair's
// start, so cuts never begin or end on a lone surrogate.
function boundary(text: string, index: number): number {
	return /[\uDC00-\uDFFF]/.test(text[index] ?? "") &&
		/[\uD800-\uDBFF]/.test(text[index - 1] ?? "")
		? index - 1
		: index;
}

// Keep both ends: commands and headers lead, errors and test totals trail.
// @lat: [[proper-compact#Evidence input]]
export function clip(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const head = boundary(text, Math.ceil(limit / 2));
	const tail = boundary(text, text.length - Math.floor(limit / 2));
	return `${text.slice(0, head)}\n[... ${tail - head} characters omitted ...]\n${text.slice(tail)}`;
}

function clipStrings(value: unknown, limit: number): unknown {
	if (typeof value === "string") return clip(value, limit);
	if (Array.isArray(value))
		return value.map((item) => clipStrings(item, limit));
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				clipStrings(item, limit),
			]),
		);
	return value;
}

function content(message: Message, limit: number): unknown {
	const textLimit = message.role === "toolResult" ? limit : limit * 10;
	if (typeof message.content === "string")
		return clip(message.content, textLimit);
	return message.content.flatMap<unknown>((block) => {
		switch (block.type) {
			case "text":
				return [{ type: "text", text: clip(block.text, textLimit) }];
			case "toolCall":
				return [
					{
						type: "toolCall",
						id: block.id,
						name: block.name,
						arguments: clipStrings(block.arguments, limit),
					},
				];
			case "image":
				return [
					{
						type: "image",
						omitted: "Image not sent to the text summarizer",
						mimeType: block.mimeType,
					},
				];
			default:
				return [];
		}
	});
}

/**
 * One JSON record per message. Escaping keeps tool output from forging another
 * role's record. `limit` clips tool output and arguments; prose gets ten times it.
 */
export function serializeMessages(
	messages: AgentMessage[],
	entries: SessionEntry[],
	phase: "history" | "turn-prefix" | "branch",
	limit = Infinity,
): string[] {
	const ids = new Map<AgentMessage, string[]>();
	const projections = new Map<
		string,
		{ message: AgentMessage; id: string }[]
	>();
	const key = (message: AgentMessage) => `${message.role}:${message.timestamp}`;
	const sources =
		phase === "branch"
			? entries.map((sourceEntry) => ({
					sourceEntry,
					messages: sessionEntryToContextMessages(sourceEntry),
				}))
			: buildSessionProjection(entries).entries;
	for (const { sourceEntry: entry, messages: projected } of sources) {
		for (const message of projected) {
			const known = ids.get(message) ?? [];
			known.push(entry.id);
			ids.set(message, known);
			// Pi constructs fresh objects for summaries, custom messages, and edits.
			if (entry.type !== "message" || message !== entry.message) {
				const group = projections.get(key(message)) ?? [];
				group.push({ message, id: entry.id });
				projections.set(key(message), group);
			}
		}
	}
	return messages.flatMap((source) => {
		const sourceIds =
			ids.get(source) ??
			(projections.get(key(source)) ?? [])
				.filter(({ message }) => isDeepStrictEqual(message, source))
				.map(({ id }) => id);
		return convertToLlm([source])
			.filter((message) => message.role !== "system")
			.map((message) =>
				JSON.stringify({
					phase,
					...(sourceIds.length === 1
						? { entryId: sourceIds[0] }
						: { entryIds: sourceIds }),
					role: message.role,
					...(message.role === "toolResult"
						? {
								toolCallId: message.toolCallId,
								toolName: message.toolName,
								isError: message.isError,
							}
						: {}),
					content: content(message, limit),
				}),
			);
	});
}

function plainText(value: Message["content"]): string {
	return typeof value === "string"
		? value
		: value
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("\n");
}

/** Entries as the model saw them: omitted ones gone, replaced content in place. */
export function applyEdits(entries: SessionEntry[]): SessionEntry[] {
	const edits = new Map(
		entries.flatMap((entry) =>
			entry.type === "context_edit"
				? [[entry.targetId, entry.replacement] as const]
				: [],
		),
	);
	return entries.flatMap((entry) => {
		const edit = edits.get(entry.id);
		if (edit === undefined) return [entry];
		if (edit === null) return [];
		if (entry.type === "message")
			return [
				{ ...entry, message: { ...entry.message, ...edit } } as SessionEntry,
			];
		return entry.type === "custom_message"
			? [{ ...entry, ...edit } as SessionEntry]
			: [entry];
	});
}

// Messages before the retained tail, back to the start of the branch. Pi's own
// projection starts at the previous compaction.
function compactedMessages(
	branch: SessionEntry[],
	firstKeptEntryId: string,
): { id: string; message: AgentMessage }[] {
	const end = branch.findIndex(({ id }) => id === firstKeptEntryId);
	const compacted = new Set(
		branch.slice(0, end < 0 ? undefined : end).map(({ id }) => id),
	);
	return applyEdits(branch).flatMap((entry) =>
		entry.type === "message" && compacted.has(entry.id)
			? [{ id: entry.id, message: entry.message }]
			: [],
	);
}

// Pi expands /skill commands inline. Skills reload from their files, so a
// quote keeps only the name.
function withoutSkillBodies(text: string): string {
	let result = "";
	let rest = text;
	for (;;) {
		const start = rest.indexOf('<skill name="');
		const end = start < 0 ? -1 : rest.indexOf("</skill>", start);
		if (end < 0) return result + rest;
		const name = rest.slice(start + '<skill name="'.length).split('"', 1)[0];
		result += `${rest.slice(0, start)}[skill ${name} loaded]`;
		rest = rest.slice(end + "</skill>".length);
	}
}

/**
 * What the user typed, quoted from the original entries on every compaction, so
 * no summary ever rewrites it. The first request and the newest messages win.
 */
// @lat: [[proper-compact#Checkpoint layout#User messages]]
export function userMessages(
	branch: SessionEntry[],
	firstKeptEntryId: string,
	budget: number,
): string {
	// Three bytes per character is the widest common text, so the first request
	// fits its budget in any language.
	const limit = Math.min(4000, Math.floor(budget / 4));
	const blocks = compactedMessages(branch, firstKeptEntryId).flatMap(
		({ id, message }) => {
			if (message.role !== "user") return [];
			const text = withoutSkillBodies(plainText(message.content)).trim();
			return text
				? [`<user-message id="${id}">\n${clip(text, limit)}\n</user-message>`]
				: [];
		},
	);
	const [first, ...rest] = blocks;
	if (!first) return "";
	const newest: string[] = [];
	let used = bytes(first);
	for (const block of rest.reverse()) {
		used += bytes(block) + 1;
		if (used > budget) break;
		newest.unshift(block);
	}
	const omitted = rest.length - newest.length;
	return [
		first,
		...(omitted
			? [
					`[${omitted} user messages omitted here; list them with ${RECALL_TOOL} role "user".]`,
				]
			: []),
		...newest,
	].join("\n");
}

function toolCalls(message: AgentMessage) {
	return message.role === "assistant"
		? message.content.flatMap((block) =>
				block.type === "toolCall" ? [block] : [],
			)
		: [];
}

const FILE_TOOLS = new Set(["read", "write", "edit"]);

function listPaths(paths: Iterable<string>, budget: number): string {
	const newest: string[] = [];
	const all = [...paths].reverse();
	let used = 0;
	for (const path of all) {
		used += bytes(path) + 3;
		if (used > budget) break;
		newest.push(`- ${path}`);
	}
	const omitted = all.length - newest.length;
	if (omitted) newest.push(`- [${omitted} older files omitted]`);
	return newest.join("\n");
}

/**
 * Files changed and files only read, newest first, from successful calls.
 * `budget` bounds each list, unlike Pi's own, which grows with the session.
 */
// @lat: [[proper-compact#Checkpoint layout#File lists]]
export function fileLists(
	branch: SessionEntry[],
	firstKeptEntryId: string,
	budget: number,
): string {
	const pending = new Map<string, { name: string; path: string }>();
	const changed = new Set<string>();
	const read = new Set<string>();
	const filePath = (name: string, args: unknown): string | undefined => {
		const path = (args as { path?: unknown } | undefined)?.path;
		return FILE_TOOLS.has(name) && typeof path === "string" ? path : undefined;
	};
	const record = (name: string, path: string) => {
		const files = name === "read" ? read : changed;
		files.delete(path);
		files.add(path);
	};
	for (const { message } of compactedMessages(branch, firstKeptEntryId)) {
		for (const { id, name, arguments: args } of toolCalls(message)) {
			const path = filePath(name, args);
			if (path) pending.set(id, { name, path });
		}
		if (message.role !== "toolResult") continue;
		const call = pending.get(message.toolCallId);
		if (call && !message.isError) record(call.name, call.path);
		// Calls made from codemode scripts are recorded on the script's result.
		for (const nested of message.nestedCalls?.calls ?? []) {
			const path = filePath(nested.name, nested.arguments);
			if (path && nested.status === "ok") record(nested.name, path);
		}
	}
	for (const path of changed) read.delete(path);
	return [
		changed.size && `# Files changed\n\n${listPaths(changed, budget)}`,
		read.size && `# Files read\n\n${listPaths(read, budget)}`,
	]
		.filter(Boolean)
		.join("\n\n");
}

function describeArguments(args: Record<string, unknown>): string {
	const given = Object.entries(args).filter(([, value]) => value !== null);
	const [only] = given;
	return given.length === 1 && typeof only?.[1] === "string"
		? only[1]
		: JSON.stringify(Object.fromEntries(given));
}

/**
 * The newest compacted tool calls, oldest first, each with the entry ID that
 * reopens its result. File tools are left to the file lists.
 */
// @lat: [[proper-compact#Checkpoint layout#Recent tool calls]]
export function recentActions(
	branch: SessionEntry[],
	firstKeptEntryId: string,
	budget: number,
	limit = 480,
): string {
	const messages = compactedMessages(branch, firstKeptEntryId);
	const results = new Map(
		messages.flatMap(({ id, message }) =>
			message.role === "toolResult"
				? [[message.toolCallId, { id, isError: message.isError }] as const]
				: [],
		),
	);
	const lines: string[] = [];
	let used = 0;
	for (const { message } of messages.reverse()) {
		for (const call of toolCalls(message).reverse()) {
			const result = results.get(call.id);
			if (call.name === RECALL_TOOL) continue;
			if (FILE_TOOLS.has(call.name) && !result?.isError) continue;
			const args = clip(describeArguments(call.arguments), limit)
				.replace(/\s+/g, " ")
				.trim();
			const line = `- [${result?.id ?? "no result"}] ${call.name}${result?.isError ? " (error)" : ""}: ${args}`;
			used += bytes(line) + 1;
			if (used > budget) return lines.join("\n");
			lines.unshift(line);
		}
	}
	return lines.join("\n");
}

// Current branch plus branches explicitly referenced by its branch summaries.
// No arbitrary session files, hidden custom state, or unrelated branches.
export function recallEntries(session: Session): SessionEntry[] {
	const entries = new Map<string, SessionEntry>();
	const pending = [session.getBranch()];
	for (let index = 0; index < pending.length; index++) {
		for (const entry of pending[index] ?? []) {
			if (entries.has(entry.id)) continue;
			entries.set(entry.id, entry);
			if (entry.type === "branch_summary")
				pending.push(session.getBranch(entry.fromId));
		}
	}
	// Session order, so a search can put the newest entry first across branches.
	return session.getEntries().filter(({ id }) => entries.has(id));
}

const RECALL_ROLES = ["user", "assistant", "toolResult"] as const;
export type RecallRole = (typeof RECALL_ROLES)[number];

/**
 * Public text of an entry as the agent originally saw it, without escaping.
 * Searches leave out recall calls: they repeat the query and are never the source.
 */
export function entryText(entry: SessionEntry, forSearch = false): string {
	return convertToLlm(sessionEntryToContextMessages(entry))
		.filter(
			(message) =>
				message.role !== "system" &&
				!(
					forSearch &&
					message.role === "toolResult" &&
					message.toolName === RECALL_TOOL
				),
		)
		.map((message) => {
			const label =
				message.role === "toolResult"
					? `[toolResult ${message.toolName}${message.isError ? " error" : ""}]`
					: `[${message.role}]`;
			const parts =
				typeof message.content === "string"
					? [message.content]
					: message.content.flatMap((block) => {
							switch (block.type) {
								case "text":
									return [block.text];
								case "toolCall":
									if (forSearch && block.name === RECALL_TOOL) return [];
									return [
										`[toolCall ${block.name}]`,
										...Object.entries(block.arguments).map(
											([name, value]) =>
												`${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
										),
									];
								case "image":
									return [`[image ${block.mimeType} omitted]`];
								default:
									return [];
							}
						});
			return parts.length ? `${label}\n${parts.join("\n")}` : "";
		})
		.filter(Boolean)
		.join("\n");
}

export interface RecallRequest {
	entryId?: string;
	query?: string;
	role?: RecallRole;
	offset?: number;
	limit?: number;
}

const MAX_MATCHES = 8;
const EXCERPT = 320;

// Entries the model can already see as they were stored. Searching them first
// only returns the request that prompted the search.
function visibleEntries(session: Session): Set<string> {
	const edited = new Set(
		session
			.getBranch()
			.flatMap((entry) =>
				entry.type === "context_edit" ? [entry.targetId] : [],
			),
	);
	return new Set(
		session
			.buildSessionProjection()
			.entries.filter(
				({ messages, sourceEntry }) =>
					messages.length > 0 && !edited.has(sourceEntry.id),
			)
			.map(({ sourceEntry }) => sourceEntry.id),
	);
}

interface Passage {
	id: string;
	text: string;
	position: number;
	words: number;
}

/**
 * Places that contain the phrase, one per excerpt's width, else the lines that contain the most of its
 * words, so a query need not guess the exact wording. At least half must match.
 */
function passages(entries: { id: string; text: string }[], query: string) {
	const phrase = query.toLowerCase();
	const words = [...new Set(phrase.split(/\s+/).filter(Boolean))];
	const exact: Passage[] = [];
	const partial: Passage[] = [];
	for (const { id, text } of entries) {
		const lower = text.toLowerCase();
		for (
			let position = lower.indexOf(phrase);
			position >= 0;
			position = lower.indexOf(phrase, position + EXCERPT)
		)
			exact.push({ id, text, position, words: words.length });
		if (exact.length || words.length < 2) continue;
		for (const { 0: line, index } of lower.matchAll(/[^\n]{1,1000}/g)) {
			const found = words.filter((word) => line.includes(word));
			if (found.length * 2 < words.length) continue;
			// Open the excerpt at the rarest-looking hit: the last word to appear.
			const position = Math.max(...found.map((word) => line.indexOf(word)));
			partial.push({
				id,
				text,
				position: index + position,
				words: found.length,
			});
		}
	}
	return exact.length
		? { matching: "phrase", found: exact }
		: {
				matching: "words",
				// Stable, so newer entries stay ahead at the same score.
				found: partial.sort((a, b) => b.words - a.words),
			};
}

// @lat: [[proper-compact#Transcript recall]]
export function recall(session: Session, request: RecallRequest): string {
	const { entryId, query, role } = request;
	if (entryId ? query || role : !query && !role)
		throw new TypeError("Specify entryId alone, or query and/or role.");
	const offset = request.offset ?? 0;
	const limit = request.limit ?? 8000;
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > 16000
	) {
		throw new RangeError(
			"offset must be nonnegative; limit must be between 1 and 16000.",
		);
	}
	const entries = recallEntries(session);
	if (entryId) {
		const entry = entries.find((candidate) => candidate.id === entryId);
		if (!entry)
			throw new ReferenceError(
				"Entry is not available in this session's current or referenced branches.",
			);
		const text = entryText(entry);
		if (!text)
			throw new TypeError("Entry contains no public conversation text.");
		const start = boundary(text, offset);
		let end = boundary(text, offset + limit);
		// A limit smaller than one character still returns it, so paging advances.
		if (end <= start) end = start + 2;
		return `${JSON.stringify({
			entryId,
			offset: start,
			nextOffset: end < text.length ? end : null,
			totalChars: text.length,
		})}\n${text.slice(start, end)}`;
	}
	if (query && query.length > 200)
		throw new RangeError("query must contain 1 to 200 characters.");
	const visible = visibleEntries(session);
	// Newest first: the latest statement of a fact is usually the one that holds.
	const candidates = entries.reverse().flatMap((entry) => {
		if (
			entry.type === "compaction" ||
			(role && !(entry.type === "message" && entry.message.role === role))
		)
			return [];
		const text = entryText(entry, true);
		return text ? [{ id: entry.id, text }] : [];
	});
	const search = (pool: typeof candidates) =>
		query
			? passages(pool, query)
			: {
					matching: "role",
					found: pool.map((entry) => ({ ...entry, position: 0 })),
				};
	const removed = search(candidates.filter(({ id }) => !visible.has(id)));
	const inContext = !removed.found.length;
	const { matching, found } = inContext
		? search(candidates.filter(({ id }) => visible.has(id)))
		: removed;
	const page = found.slice(offset, offset + MAX_MATCHES);
	return JSON.stringify({
		matching,
		total: found.length,
		...(inContext && found.length
			? { note: "Only messages still in your context match." }
			: {}),
		matches: page.map(({ id, text, position }) => {
			const start = boundary(text, Math.max(0, position - EXCERPT / 4));
			return {
				entryId: id,
				offset: start,
				totalChars: text.length,
				excerpt: text.slice(start, boundary(text, start + EXCERPT)),
			};
		}),
		nextOffset:
			offset + page.length < found.length ? offset + page.length : null,
	});
}
