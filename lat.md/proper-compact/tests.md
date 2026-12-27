---
lat:
  require-code-mention: true
---
# Verification

Offline tests exercise real Pi compaction and session persistence, request reuse, registry routing, checkpoint layout, recall, and lifecycle safety with deterministic model replies. They do not establish live-model summary quality.

## Configuration and validation

Configuration rejects invalid types, ambiguous models, unknown fields, and unsafe budgets, and accepts files that still contain the retired call limit. Malformed configuration is not overwritten.

Checkpoints require a finished reply, a complete bounded envelope, and nonempty Goal, Progress, and Next Steps. Text around the envelope is dropped, a closing tag quoted inside it survives, and minor sections may be renamed or reordered.

A configured ID naming the session model keeps the session's widened context window.

## Settings menu

Menu fixtures exercise the registered command's native dialogs, covering all settings, current values, scoped models, automatic defaults, invalid input, cancellation, fresh-disk merging, shutdown, and headless JSON updates.

Fixtures verify no model calls or writes on dismissal, and no replacement of malformed configuration. Dialog behavior is tested without an interactive terminal or credentials.

## Live request reuse

A warm session's summary request must equal its last request plus the messages stored since and one instruction, with no parameter that could change the cache key.

Fixtures skip the replay for an expired cache, a provider without one, another summarizer model, a changed model or branch, an edit or unannounced compaction inside the prefix, and a nearly full window. A payload that no longer extends the sent one, because messages, tools, or the prompt changed after the hook, is refused before sending. Blocked images never travel, and a failed switch to another model never returns the conversation to the first. A replay or retry billed as new input is not repeated. A malformed cached reply is requested once more, then the transcript takes over with usage and reasons kept. A stalled replay leaves time for the transcript, while cancellation ends both. A forced system prompt is replayed as sent, and effort changes only on models that support it mid-conversation.

## Checkpoint layout

Sections copied from session entries must be exact, bounded, and independent of what the model wrote.

User messages are quoted across three compactions with edits applied, withdrawn messages and skill bodies left out, and tool output unable to forge one. Long histories keep the first request and the newest messages. File lists come from direct and nested calls that succeeded, the tool log carries result IDs, and all sections shrink with the context window.

## Append-only checkpoints

Earlier checkpoints must survive word for word except for their outdated plan, and be folded together only past the size limit.

A stock Pi checkpoint is carried over without its file lists, and a section stock Pi added after a 0.4.7 checkpoint survives.

## Evidence and clipping

Clipped output keeps both ends, result status, IDs, and distinct repeated results, and never splits a surrogate pair. Tool output that imitates a record stays inside its own.

A transcript tightens its clips before dropping the oldest records, and fails before inference when nothing fits. Claude input is estimated with its denser tokenizer. Native custom-message, branch-summary, and compaction projections retain provenance; indistinguishable projections return candidate IDs. Replaced user, assistant, tool-result, and custom-message content keeps its source ID, and omitted attempts stay out.

## Automatic budgets

One request must hold a full session at 32,768, 272,000, and 1,000,000 tokens for both compaction and branch summaries, with room left for output at Claude's measured token density.

Explicit limits override automatic ones. Reasoning output does not count against the checkpoint size limit, and an oversized checkpoint falls back visibly.

## Native compaction lifecycle

Pi 1.12.0 AgentSession compaction methods persist hook summaries, native cut boundaries, and usage while preserving original entries.

The offline prototype fixture supplies the host's message-provenance map. Split focus and every previous checkpoint survive three cycles; outgoing prompts separate conversation data from instructions, include public progress, and exclude private thinking, signatures, and retained later messages.

## Failure and cancellation

Rejected output delegates visibly to stock or cancels according to configuration. Preflight spends nothing on impossible plans.

Plain-text refusals never become custom checkpoints: stock policy persists only the fallback, while cancel policy retains the prior context. Both preserve returned failed-attempt usage, and the stock-fallback case requires a `proper-compact` usage entry naming the summary model, the `failed` status, and that usage.

Shutdown, repeated session start, uncooperative completions, and deadlines cannot persist partial state or silently start fallback inference. A deterministic queued-abort race verifies that delivered usage is retained without checkpoint persistence.

## Provider routing

The native registry/runtime path retains request-time endpoint, header, and environment overrides. Transcript calls constrain the request-local model ceiling without changing the active model or exposing tools.

A simulated pending-overflow wrapper covers a transcript request without a captured live request: hook order or a different model avoids the synthetic error. It does not test live CPA transport compatibility.

## Branch summaries and recall

Branch summaries require opt-in and retain focus. Recall pages original public text after compaction, follows explicit source-branch references, excludes unrelated branches and private data, and paginates search without repeating matches.

Search finds text containing quotes and line breaks, counts every occurrence of a phrase, ranks passages by matching words when the phrase is absent, lists entries by role, and never matches its own calls. Messages still in context match only when nothing else does.

An emoji fixture pages at limits that cut inside surrogate pairs, including a limit below one character and a caller offset inside a pair, and requires well-formed pages that reassemble the original and well-formed search excerpts.

Context-edit replacements and omissions affect ordinary compaction and branch summaries, matching stock Pi. A native branch-collection regression verifies that recall still returns the original evidence.

Native disk resume retains original entries and compaction usage. Branch extraction keeps the active path but drops abandoned source entries; recall cannot follow missing references into the parent session file.

## Skill interoperability

proper-base restores explicitly invoked skills exactly once after custom compaction using unchanged session history. Compaction does not replace its context transform or require an installation order.

## Bundled loading

Distributed runtime files load with Pi's public virtual module roots and register only the intended hooks, command, and recall tool. No private provider-module imports or ordinary context-pruning handlers are introduced.
