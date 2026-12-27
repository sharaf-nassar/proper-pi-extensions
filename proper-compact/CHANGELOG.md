# Changelog

## [0.5.0]

Compaction now asks the session model to write the checkpoint from the conversation it already has, billed at the cached rate, instead of paying to send it all again. Your own messages are kept word for word.

### Highlights

- **Summaries from the cached conversation** - When the prompt cache is warm, the summary request repeats the session's last request and adds one instruction. The model sees every message unclipped and in its original role.
- **Your messages are never summarized** - Each checkpoint quotes them from the session, so constraints survive any number of compactions.
- **File lists and recent tool calls** - Checkpoints list files changed and read, and the latest tool calls with IDs that reopen their output.
- **Earlier checkpoints stay as written** - New checkpoints are added after the old ones. They are merged only once they grow large.

### Improvements

- **Better recall search** - `compact_recall` ranks passages by matching words when the exact phrase is absent, can list messages by `role`, returns readable text instead of escaped JSON, and no longer returns its own earlier calls or your latest request.
- **One request for any session size** - Without a warm cache, long tool output keeps its beginning and end, clipped just enough to fit. Sequential summary calls are gone.
- **Fewer rejected checkpoints** - Renamed or reordered minor sections are accepted. A malformed cached reply is requested once more.
- **Failure reasons are recorded** - Hidden attempt entries say why a request failed.

### Fixes

- **Overflow on large Claude sessions** - Input was underestimated by about a third, so summaries near a 1M window could be rejected.
- **Timeouts on 272K windows** - Three sequential calls often ran out of time.
- **Branch summaries honor context edits** - Text hidden or replaced in context stays out of `/tree` summaries, as in stock Pi since 1.5.0.

### Upgrade Notes

- `maxCalls` is retired and ignored in saved settings.
- `maxInputTokens` now limits only the transcript sent when the cache is not used. If you lowered `maxInputTokens` or `maxOutputTokens` to work around the problems above, set both back to `null`.
- On models that cannot change effort within a conversation, Claude included, summaries use the session's thinking level.

## [0.4.7]

Tested compaction, branch summaries and recall with Pi 1.12.0. To keep summaries on one provider when switching models, choose an exact `provider/model-id` in `/compact-config`.

Pi removed the Bedrock IDs `anthropic.claude-fable-5-1` and `anthropic.claude-fable-5-2`. If you saved either one, select an available `global.` or `us.` variant.

## [0.4.6]

Tested compaction, branch summaries, and transcript recall with Pi 1.11.0. No changes to runtime behavior or configuration.

## [0.4.5]

Maintenance release for Pi 1.10.0. Compaction and recall behave as in 0.4.4. The package is tested against Pi 1.10.0.

## [0.4.4]

Failed and cancelled summary attempts now count toward Pi's session cost. The package is tested against Pi 1.8.0.

### Improvements

- **Cost of failed summaries in the footer** - On Pi 1.8.0 or newer, tokens spent on a summary attempt that failed or was cancelled are added to the footer cost and `/session` totals. Successful summaries were already counted.

## [0.4.3]

Maintenance release for Pi 1.7.0. Compaction and recall behave as in 0.4.2. The package is tested against Pi 1.7.0.

## [0.4.2]

Recall no longer garbles emoji and other characters outside the Basic Multilingual Plane at page and excerpt edges. The package is tested against Pi 1.5.2.

### Fixes

- **Whole characters in recall pages and excerpts** - `compact_recall` pages and search excerpts now begin and end on complete characters, and continuation offsets follow the adjusted cut.

## [0.4.1] - 2026-11-02

Updates proper-compact for Pi 1.5.0 compatibility. Aggregated summary usage is now flagged as provider-billed only when every underlying call was, matching Pi's own accounting rule.

### Improvements

- **Accurate provider-billed usage reporting** - Combined compaction usage reports `totalFromProvider` only when every call was provider-billed, so cost telemetry stays truthful across multi-call summaries.

### Upgrade Notes

- Requires Pi 1.5.0. The previous `undici` override has been removed since Pi now pins it directly.

## [0.4.0] - 2026-10-29

Default output budgeting now adapts to each summarizer's own context window, so long reasoning no longer eats the retained checkpoint. The release also tracks Pi 1.4.0 and raises the pinned Undici to a non-vulnerable version.

### Highlights

- **Automatic output sizing** - `maxOutputTokens` now defaults to automatic and uses the summarizer's own output limit, capped at half its context window, instead of a fixed 8,192-token ceiling that long reasoning could exhaust.
- **Separate checkpoint byte limit** - Retained checkpoint text has its own 32 KiB JSON-encoded cap, scaled down with the input budget, so reasoning tokens no longer compete with evidence for space.
- **Pi 1.4.0 compatibility** - Resumed sessions keep explicitly enabled skill tools, chunked automatic compaction separates reasoning budgets from retained checkpoints, and workflow workers use native completion notices.

### Improvements

- **Clearer output limit control** - The settings menu accepts blank or `auto` for the output limit, matching the input limit, and the README documents the new automatic budget behavior and byte reserve.

### Fixes

- **Vulnerable Undici pinned out** - Overrides force Undici 8.12.3 in place of the vulnerable 8.10.2 pin.

### Upgrade Notes

- `maxOutputTokens` default changed from 8192 to null (automatic). Existing explicit numeric values keep working unchanged; set a number in `~/.pi/agent/proper-compact.json` to restore the previous fixed ceiling.
- Requires Pi 1.4.0.

## [0.3.1] - 2026-10-21

Maintenance release — no user-facing changes.

## [0.3.0] - 2026-10-06

proper-compact preserves complete public evidence during Pi compaction instead of relying on clipped tool output. Bounded summaries and scoped transcript recall help long sessions retain exact failures, decisions, and source context. Native settings provide control over models, budgets, timeouts, and fallback behavior.

### Highlights

- **Complete compaction evidence** - Sends all selected public text to the summarizer, using bounded sequential requests when one request cannot hold the full source.
- **Scoped transcript recall** - Adds `compact_recall` for searching and paging original public text from the current session and explicitly referenced branches.
- **Configurable summarization** - Adds `/compact-config` with native and JSON controls for model selection, reasoning, token limits, call limits, deadlines, and failure policy.

### Improvements

- **Safer continuation checkpoints** - Separates conversation evidence, prior checkpoints, and continuation instructions while preserving usage accounting, source references, and branch-aware history.

### Fixes

- **Reliable context edits and cancellation** - Honors branch-local replacements and omissions, preserves source entry IDs, and prevents cancellation or session replacement from writing stale summaries or triggering fallback.

### Upgrade Notes

- Requires Pi 0.87.0 or later and Node 22.19 or later. Install with `pi install npm:proper-compact`, run `/reload`, then use `/compact-config` for optional setup.
- Load the CLIProxyAPI provider extension before proper-compact when using its active model, or select another summarizer model, to avoid pending overflow intercepting summary requests.
