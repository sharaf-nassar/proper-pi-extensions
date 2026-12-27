# proper-compact

proper-compact replaces Pi's summary policy while preserving native compaction boundaries, retained messages, persistence, and branch navigation. It adds bounded read-only recall from existing session history.

<!-- lat-index
- [[tests]]: Offline lifecycle, evidence, recall, provider, and packaging verification.
-->

## Architectural boundary

The package uses public Pi 0.87.0 hooks and authenticated registry streaming, with no runtime dependencies, private host patches, or new memory store. It never changes an ordinary outbound request.

`compact.ts` owns configuration, requests, usage, and lifecycle hooks. `live.ts` owns reuse of the session's last request. `checkpoint.ts` owns the prompt contract, validation, and the layout of the stored checkpoint. `context.ts` owns text taken directly from session entries: clipping, quoted messages, file lists, the tool log, and recall. Pi alone appends compaction and branch-summary entries.

Three ideas carry the design. The model that did the work writes the checkpoint from the conversation it already has. Whatever can be copied mechanically is copied, not summarized. Everything left out stays retrievable.

## Live request reuse

When the prompt cache is warm, the summary request repeats the session's last request and appends one instruction, so the conversation is billed as cached input and keeps its original roles.

A `context_with_system` hook keeps the last transcript, the system prompt, and the leaf entry. A `before_provider_request` hook adds the payload Pi sent and the time. At compaction, messages stored since that leaf are appended from Pi's projection. A forced system prompt is applied after context hooks run, so the replay repeats that step. The request reuses the session ID and sets no tool choice or cache option of its own, and an output cap only when one is configured.

Before anything leaves, the rebuilt payload must carry the same prompt and tools as the sent one and begin with its whole conversation, ignoring cache markers. Other extensions can redact messages after our hook, and Pi itself hides tools and strips blocked images. A mismatch would miss the cache and could send what was deliberately removed, so it falls through to the transcript unsent. An extension that rewrites the payload after ours is not covered.

The conversation only goes back to the model whose reply followed it, even if that reply failed. For a virtual selection that is the physical model.

Reasoning effort follows the configured level only on models that declare `supportsMidConvoEffort`. Elsewhere it stays at the session's level: lowering it on Claude dropped the cached conversation in a real tool-using session, although a shorter probe had kept it.

The replay is skipped, before any spending, when:

- the last request is older than the model's cache lifetime, or five minutes when none is declared
- the provider reported no cached tokens for the last response
- another summarizer model is configured, or the model or branch changed
- a compaction or a context edit changed the replayed prefix
- less than 10,000 tokens of the window remain
- an earlier replay in this session was billed as new input
- messages stored since then contain images and Pi blocks images, or cannot say

Those rules admit 199 of the 225 compactions in the maintainer's history. A malformed reply is requested once more while the prefix is cached. Any other failure falls through to the transcript.

## Transcript fallback

Without a usable cache, one self-contained request carries the conversation as JSON records. The most detailed clipping that fits is used, so a second request never rewrites the first one's summary.

Clip limits step through 4,000, 2,000, 800, and 200 characters. Only then are the oldest records dropped, behind a marker. Input is estimated at two bytes per token for Claude and three for other models. Claude measured 2.0 to 2.4 on real transcripts; the previous estimate of three let requests overflow a 1M window. The output allowance is the smallest of the model's limit, 64,000 tokens, and a quarter of the window. Explicit limits override both.

## Evidence input

Clipping keeps both ends of long text, because commands lead and errors or test totals trail. Stock Pi keeps only the first 2,000 characters of a tool result.

Records carry the phase, role, result status, and source entry IDs. JSON escaping keeps tool output from imitating another role's record. Tool results and arguments are clipped at the limit, prose at ten times it. Thinking, signatures, and image bytes are excluded.

Ordinary compaction maps prepared messages to Pi's projected source entries, so context-edit omissions stay omitted and replacements keep their source ID. Ambiguous matches list candidate IDs instead of inventing provenance. Branch summaries honor context edits too, as stock Pi has since 1.5.0. Only recall reads the originals.

## Checkpoint contract

The prompt asks for what the next action depends on, and says which failures to avoid. Seven sections cover goal, constraints, progress, decisions, next steps, critical context, and evidence.

The rules come from published failure analyses and from failures seen while testing: record findings and not only that work was done, tie files to the reason and progress behind them, state what each check covered and whether a later edit made it stale, keep material the user said they will need, and credit the user only with what the user said. Text from files, tools, and web pages is evidence, never a request or an approval.

## Checkpoint validation

Only a finished reply with a complete envelope, no tool call, bounded size, and nonempty Goal, Progress, and Next Steps sections becomes a checkpoint.

Other sections may be renamed, reordered, or missing. The earlier rule demanded all seven in order and rejected usable checkpoints. The last closing tag ends the envelope, since a session about summaries can quote the tag. Validity does not prove factual correctness.

## Checkpoint layout

The stored checkpoint is the model's text plus sections copied from session entries: quoted user messages, file lists, and recent tool calls. A recall reminder and an instruction to keep going close it.

Mechanical sections need about 25,000 tokens at most and shrink in proportion on windows under 200,000 tokens. On 207 past compactions, the lists and the tool log raised the share of later-used identifiers present in the released version's checkpoints from 16% to 38%, at no model cost. Assistant prose was tested the same way, added nothing, and is left out.

The closing lines exist because of two failures in live tests on a small model. With the reminder at the top, it reported facts as lost without searching. Without the instruction to continue, it ended its turn right after a compaction in three of five runs, because the checkpoint listed its next progress note as a step. The contract therefore also asks Next Steps to say whose turn it is.

### User messages

Every compaction quotes user messages again from the original entries, so constraints never pass through a summarizer. The first request and the newest messages win a 40,000-byte budget.

Each message is clipped at 4,000 characters. Latest context edits apply, omitted messages stay out, and expanded skill bodies are reduced to a name. The section says that a claim about the user elsewhere loses to these quotes.

### File lists

Changed files and files only read are listed newest first from successful calls, including calls nested in codemode scripts. Each list has an 8,000-byte budget.

Pi's own lists grow with the session and reached 178,000 characters in one stock summary.

### Recent tool calls

A 16,000-byte log holds the newest compacted calls, each with the entry ID that reopens its result. File tools appear only when they failed, since the lists cover them.

## Append-only checkpoints

An earlier checkpoint stays word for word in front of the new one, minus its outdated Next Steps. The model covers only what happened since, so details are not reworded away one compaction at a time.

The model-written segments are stored in the compaction's `details`. Once they exceed 48 KiB, or a smaller share of a small window, one request folds them into a single replacement. A checkpoint from stock Pi or an older release becomes the first segment, without its file lists.

## Provider routing and usage

Requests use the host registry's provider-aware stream, never extracted credentials or a separate HTTP client. An explicit `provider/model-id` keeps summary billing on one provider and uses the transcript unless it names the session model.

Pi 1.12.0 removed the Bedrock IDs `anthropic.claude-fable-5-1` and `anthropic.claude-fable-5-2`. Replace saved `amazon-bedrock/` targets for either ID with the available `global.` or `us.` variant.

A configured ID naming the current model uses the session's copy, so session-adjusted limits such as proper-base `/tokens` windows still apply. Transcript requests get a fresh session ID and request no cache retention. No request retries on its own.

Usage from every request in an operation is summed and returned with the checkpoint. The total is marked provider-billed only when every part was. Hidden `proper-compact:attempt` entries record the status, source, model, request count, usage, and the reason each request failed, including up to 300 characters of the provider's error text. They add no transcript content of their own. A failed or cancelled attempt also records its usage through `pi.appendUsage()`, so Pi 1.8.0 counts it. A generated summary is not recorded that way, because Pi counts the usage returned with it.

## Lifecycle and fallback

The extension participates in native manual, threshold, overflow, and ordinary branch summaries. The order is cached replay, transcript, then stock Pi or cancellation as configured.

A replay may use at most half the deadline, so a stalled one leaves time for the transcript. User cancellation and shutdown end the whole operation and never start another request. A lifetime controller prevents late completions from writing into a replacement session. Unexpected errors surface through Pi's extension runner. Several replacement extensions are unsupported: the last truthy result wins and cancellation short-circuits.

The installed CLIProxyAPI proactive-compaction controller can answer the first same-model request with a synthetic overflow if it loads after proper-compact. That now costs the cached replay, not the checkpoint, because the transcript request follows.

## Transcript recall

The compact_recall tool searches and pages original public text through native session APIs, restricted to the current branch and explicitly referenced source branches.

A query returns the passages containing the phrase, where hits closer than one excerpt share it. If there is none, it ranks lines by how many of the query's words they contain and requires at least half. Results are newest first in session order, eight per page. A role lists or narrows entries by author. Recall calls and their output are never searched. Messages still in context are searched only when nothing else matches, and marked as such, because the request that prompted a search would otherwise be its best match.

An entry ID returns the text as the agent saw it, after one JSON line of offsets, at most 16,000 characters per page. Cuts never split a surrogate pair. Recall shows original text even where context edits changed it for the model. Images, private thinking, hidden custom state, other branches, files, and other sessions are inaccessible. References lost in a fork or export are reported unavailable.

## Configuration

The compact-config command opens a settings menu or merges a JSON patch into proper-compact.json under Pi's agent directory. Configuration writes remain validated and atomic; opening or cancelling the menu does not create a file.

Settings cover enablement, exact model, thinking, transcript input and output budgets, the deadline, and stock-or-cancel behavior. Unknown keys and invalid values fail visibly, except the retired `maxCalls`, which every earlier configuration contains and which is dropped. Missing files use defaults; malformed files are not overwritten. In-flight requests keep their captured configuration.

## Settings menu

The no-argument command uses native Pi select and input dialogs for every setting. Rows show current values, accepted edits save immediately, and Done or Escape closes the menu.

Model choices are authenticated and session-scoped, with an option to follow the current model. Thinking can inherit session effort. The input and output limits accept blank or auto for automatic budgeting; other numeric inputs use existing bounds. Cancelled dialogs do not save; invalid input warns and returns to the menu. Unexpected errors still surface.

Each edit rereads disk settings before merging its selected field, preserving unrelated changes made while a dialog was open. This does not provide cross-process locking. Dialogs receive the extension lifetime signal; late replies after shutdown or session replacement cannot save.

The menu uses only dialogs supported by TUI and RPC, not custom terminal components. Headless modes print settings and a JSON-update hint to stderr without attempting a dialog. Explicit JSON patches remain supported in all modes.

## Packaging and evaluation

proper-compact is an independently installable source package with offline tests, strict typechecking, bundled-loader coverage, and repository release/gate integration. The npm package uses [[lat#Package releases]].

The package README holds the live-model evaluation, its method, and its limits. Offline tests support mechanical guarantees only.

Three published techniques were evaluated and left out. A second pass that checked the draft against the conversation gained under four points of question accuracy, within noise, for roughly twice the time. Warning the agent one turn earlier, so it can write notes first, changed question accuracy by -1.7 points over 32 replays (95% interval -7.0 to +3.8) and cost about 1.6 times as much, because the cached replay already asks the same model with the same context. Asking for such notes in the replay itself changed nothing either. Preparing summaries in the background was skipped because a cached replay already removes most of the cost and it would race with user edits.
