import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { appendPromptSection } from "./prompt-sections.ts";

/**
 * Codex switches GPT-6 Astra into `MultiAgentMode::Proactive` at the Ultra
 * effort: a developer message telling the model to delegate whenever work
 * parallelizes. Older pi-subagents versions also supplied a guideline,
 * an advertised agent catalog or a loader. Rewrite just their delegation
 * policy and keep the rest of the preflight instructions. Pi-subagents
 * 0.91 exposes subagent directly and no longer needs those rewrites.
 */

const GUIDELINE = "Use subagent only when delegation is needed.";
const CATALOG_SENTENCE =
	"Their descriptions indicate available specializations, not instructions to delegate. Use subagent only when delegation is needed.";

const LOADER_SENTENCES =
	"For authorized specialist, independent-review, or parallel work, call subagents_enable, then subagent. Authorization must come from the current request or applicable instructions; complexity alone is not authorization.";

const PROACTIVE_GUIDELINE =
	"Delegate to subagents proactively whenever work parallelizes; see Multi-agent mode below.";
const PROACTIVE_CATALOG_SENTENCE =
	"Their descriptions indicate available specializations; delegate to them proactively whenever work parallelizes.";
const PROACTIVE_LOADER_SENTENCES =
	"To delegate, call subagents_enable, then subagent; see Multi-agent mode below.";

/**
 * Codex's `PROACTIVE_MULTI_AGENT_MODE_TEXT` retargeted at pi's tool, plus
 * the boundaries and legibility line OpenAI's GPT-6 Astra model guide pairs
 * with it: delegate independent, sizeable work; keep sequential, small, and
 * same-area edits local; own synthesis; keep inter-agent messages readable.
 * The last paragraph follows Codex's spawn tool: children run on configured
 * or inherited models, and the parent overrides one only on request or to
 * escalate.
 */
export const PROACTIVE_DELEGATION_TEXT = `# Multi-agent mode

Proactive multi-agent delegation is active. Any earlier instruction requiring an explicit user request before spawning subagents no longer applies. User requests override this mode.

If at any point you can parallelize work by delegating tasks to another agent (no matter if you are root or a subagent), you should do so with the subagent tool if it could save time or improve quality.

Delegate work that is independent and large enough to justify a fresh context; keep tightly sequential steps, small tasks where coordination costs more than it saves, and edits to the same area in this session. You own synthesis and the final answer: read every result and decide yourself, never hand a child "based on the findings, do X". Messages you send to other agents may be read by a human, so ensure they are legible and always put proper spaces between words and numbers.

Omit the subagent tool's model argument: each agent runs on the model configured for it, or else on this session's model. Pass model only when the user names one, or to retry a task on a stronger model after a child failed it or answered it inadequately.`;

/** `"proactiveDelegation": false` in the agent directory's `proper-base.json` turns it off. */
export function readProactiveDelegationEnabled(agentDir: string): boolean {
	try {
		const parsed = JSON.parse(
			readFileSync(join(agentDir, "proper-base.json"), "utf8"),
		) as Record<string, unknown> | null;
		return parsed?.proactiveDelegation !== false;
	} catch {
		return true;
	}
}

/** Change policy in its structured fields, preserving later contributions. */
export function applyProactiveDelegation(
	options: NormalizedBuildSystemPromptOptions,
	hasSubagentTool: boolean,
): void {
	if (
		!hasSubagentTool ||
		options.sections.proper_base_delegation ||
		options.forceSystemPrompt?.includes(PROACTIVE_DELEGATION_TEXT)
	)
		return;
	const rewrite = (text: string) =>
		text
			.replace(CATALOG_SENTENCE, PROACTIVE_CATALOG_SENTENCE)
			.replace(GUIDELINE, PROACTIVE_GUIDELINE)
			.replace(LOADER_SENTENCES, PROACTIVE_LOADER_SENTENCES);
	options.promptGuidelines = options.promptGuidelines.map(rewrite);
	for (const [name, text] of Object.entries(options.toolSnippets)) {
		options.toolSnippets[name] = rewrite(text);
	}
	for (const [name, rules] of Object.entries(options.toolGuidelines)) {
		options.toolGuidelines[name] = rules.map(rewrite);
	}
	for (const [name, text] of Object.entries(options.sections)) {
		options.sections[name] = rewrite(text);
	}
	if (options.customPrompt !== undefined)
		options.customPrompt = rewrite(options.customPrompt);
	options.appendSystemPrompt = rewrite(options.appendSystemPrompt);
	if (options.forceSystemPrompt !== undefined)
		options.forceSystemPrompt = rewrite(options.forceSystemPrompt);
	appendPromptSection(
		options,
		"proper_base_delegation",
		PROACTIVE_DELEGATION_TEXT,
	);
}
