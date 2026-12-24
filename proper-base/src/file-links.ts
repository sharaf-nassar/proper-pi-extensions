import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type Component,
	getCapabilities,
	type Token,
} from "@earendil-works/pi-tui";
import { installWrapper } from "./host-interop.ts";
import { fileHyperlink } from "./osc8-link-ids.ts";

const PATH_HINT = /\/[^\s/]|\.[\p{L}\p{N}]/u;
const REFERENCE = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?\d+)?)$/u;
const WORD =
	/(?<=^|[\s(])(?:"([^"\n]+)"|'([^'\n]+)'|[\p{L}\p{M}\p{N}_@.+~%#=/:-]+)(?=$|[\s),;!?]|[.:](?:\s|$))/gu;

function existingPath(path: string): string | undefined {
	if (!/(?:^|\/)\.\.(?:\/|$)/u.test(path))
		return existsSync(path) ? path : undefined;
	// path.resolve and pathToFileURL collapse '..' before following symlinks.
	try {
		return realpathSync.native(path);
	} catch (error) {
		if (
			error instanceof Error &&
			"syscall" in error &&
			error.syscall === "realpath"
		)
			return undefined;
		throw error;
	}
}

let hasCode: boolean | undefined;
function target(label: string, cwd: string): string | undefined {
	if (/^(?:\/\/|[a-z][\w+.-]*:\/\/)|\p{Cc}/iu.test(label)) return;
	const absolute = label.startsWith("/")
		? label
		: label.startsWith("~/")
			? `${homedir()}${label.slice(1)}`
			: `${cwd}/${label}`;
	const exact = existingPath(absolute);
	if (exact) return pathToFileURL(exact).href;
	const reference = REFERENCE.exec(label);
	if (!reference) return;
	const file = existingPath(absolute.slice(0, -reference[0].length));
	if (!file) return;
	const url = pathToFileURL(file);
	hasCode ??=
		process.env.PATH?.split(delimiter).some((dir) =>
			existsSync(join(dir, "code")),
		) ?? false;
	if (!hasCode) return url.href;
	return `vscode://file${url.pathname}:${reference[1] ?? reference[3]}:${reference[2] ?? 1}`;
}

/** One lookup per distinct candidate, including misses and table measurement. */
export function createPathLinker(cwd: string) {
	const targets = new Map<string, string | undefined>();
	function link(label: string): string {
		if (!PATH_HINT.test(label)) return label;
		if (!targets.has(label)) targets.set(label, target(label, cwd));
		const uri = targets.get(label);
		return uri ? fileHyperlink(label, uri) : label;
	}
	return (text: string, code: boolean) => {
		if (!PATH_HINT.test(text)) return text;
		if (code) return link(text);
		return text.replace(WORD, (word, double, single) => {
			const quoted = double ?? single;
			if (quoted) return `${word[0]}${link(quoted)}${word[0]}`;
			const label = word.replace(/(?<!\.)\.$|:$/u, "");
			return link(label) + word.slice(label.length);
		});
	};
}

type Linker = ReturnType<typeof createPathLinker>;
type MarkdownHost = Component & {
	renderInlineTokens(tokens: Token[], style: unknown): string;
};
type Assistant = Component & {
	isStreaming?: boolean;
	markdownSlots?: { kind: string; markdown: MarkdownHost }[];
};

function linkedToken(token: Token, link: Linker): Token {
	switch (token.type) {
		case "codespan":
			return { ...token, text: link(token.text, true) };
		case "text":
			if (!token.tokens?.length)
				return { ...token, text: link(token.text, false) };
			break;
		case "strong":
		case "em":
		case "del":
		case "paragraph":
			break;
		default:
			return token;
	}
	if (!token.tokens) return token;
	return {
		...token,
		tokens: token.tokens.map((child) => linkedToken(child, link)),
	};
}

// A growing list can render on every token. Keep its lookups only while
// streaming. Null marks a slot already rendered with final links.
const streamingLinks = new WeakMap<MarkdownHost, Linker | null>();

function wrapInlineRenderer(markdown: MarkdownHost, link: Linker) {
	const original = markdown.renderInlineTokens;
	let nested = false;
	function render(this: MarkdownHost, tokens: Token[], style: unknown) {
		// Only visit the outer token list: Pi recursively renders link labels too.
		if (nested) return original.call(this, tokens, style);
		nested = true;
		try {
			return original.call(
				this,
				tokens.map((token) => linkedToken(token, link)),
				style,
			);
		} finally {
			nested = false;
		}
	}
	return installWrapper(markdown, "renderInlineTokens", render);
}

// @lat: [[lat.md/proper-base/lifecycle#Prompt history lifecycle#Hyperlink identity]]
export function renderAssistantWithLinks(
	assistant: Assistant,
	width: number,
	cwd: string,
): readonly string[] {
	if (!Array.isArray(assistant.markdownSlots) || !getCapabilities().hyperlinks)
		return assistant.render(width);
	const restore: Array<() => void> = [];
	let link: Linker | undefined;
	try {
		for (const { kind, markdown } of assistant.markdownSlots) {
			if (
				kind !== "text" ||
				typeof markdown?.renderInlineTokens !== "function" ||
				typeof markdown.invalidate !== "function"
			)
				continue;
			const previous = streamingLinks.get(markdown);
			// Pi reuses unchanged blocks across initial attachment and stream end.
			if (previous === undefined || (!assistant.isStreaming && previous))
				markdown.invalidate();
			link ??= (assistant.isStreaming && previous) || createPathLinker(cwd);
			streamingLinks.set(markdown, assistant.isStreaming ? link : null);
			restore.push(wrapInlineRenderer(markdown, link));
		}
		return assistant.render(width);
	} finally {
		for (const remove of restore) remove();
	}
}
