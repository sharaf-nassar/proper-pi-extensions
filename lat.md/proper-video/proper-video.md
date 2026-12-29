# proper-video

proper-video attaches local video files natively to outgoing provider requests for supported Gemini and CLIProxyAPI routes in Pi, keeping video bytes in its own store for the active run only.

<!-- lat-index
- [[tests]]: Offline container, duration, configuration, real-serializer, live-session, and bundled-loader verification.
-->

## Architectural boundary

The package is a self-contained TypeScript extension with zero runtime npm dependencies, no external CLI tools, and no reliance on user skills or other extensions.

[[proper-video/video.ts#properVideo]] registers the `read_video` tool (`exposure: "model-only"`, `executionMode: "sequential"`), a `tool_call` usability guard on `read`, a `before_provider_request` copy-on-write injector, a `cache_warming_decision` guard, run-lifecycle cleanup hooks, a `before_agent_start` handler that makes the tool's prompt lines true for the selected model (see [[proper-video#Native agent routes]]), and a `message_end` handler for finalized tool-error revocation and assistant error/diagnostic redaction. There is no duplicate-load guard: Pi gives every loaded copy its own API object, keeps the first `read_video` registration, and reports the conflict, so a second copy's store stays empty and its hooks do nothing.

`exposure: "model-only"` prevents `codemode` scripts from invoking `read_video` as a nested call whose output never produces a top-level transcript tool result to inject into. `executionMode: "sequential"` prevents concurrent file reads from multiplying transient buffer and base64 allocations.

## Route authorization

[[proper-video/payload.ts#resolveVideoRoute]] requires both a supported wire API and an allowed `{ provider, id }` model rule before staging or injecting video bytes.

Payload shape alone cannot authorize video delivery because `openai-responses`, `openai-codex-responses`, and `cliproxyapi-codex-responses` serialize similar `{ model, input, stream }` bodies while direct OpenAI and ChatGPT Codex endpoints reject `input_video`. Wire adapters exist only for `google-interactions` and `cliproxyapi-codex-responses`; every other `api` fails closed even under wildcard user rules.

Pi identifies virtual selections with `api === "pi-virtual"`. During tool execution, `read_video` resolves the physical model from the exact non-virtual branch assistant message matching `{ id: toolCallId, name: "read_video" }`, falling back to concrete `ctx.model` only for direct calls without a matching branch entry. During `before_provider_request`, a concrete `ctx.model` must match `payload.model` directly; under a virtual selection, physical candidates for `payload.model` compatible with the payload wire (excluding `google-interactions` and native bridge APIs on Responses payloads) are resolved from `ctx.modelRegistry` and fail closed whenever any remaining candidate is unauthorized for that wire. Built-in rules enable `gemini-*` on `google-interactions` and `cliproxyapi/glm-5.3-flash*` on `cliproxyapi-codex-responses`.

## Native agent routes

A model served by an agent bridge gets no injected bytes; [[proper-video/payload.ts#resolveNativeRoute]] names the agent's own file tool and every message the model sees points there.

A bridge such as `@estebanforge/pi-antigravity-bridge` (provider `antigravity`, api `agy-bridge`) hands each turn to another agent that keeps its own history and tools. It never fires `before_provider_request` and passes only text and images from Pi tool results, so there is no request to inject into. agy's native `read_file` opens local video itself, with its own format, size and context limits, so the byte caps and token estimate do not apply on this route. The route table is keyed by api and carries the tool name, an options hint, and a limits rule; its built-in rule allows `gemini-*` only, because agy refuses video on its Claude models, and user `rules` apply as on wire routes.

The bridge forwards Pi's system prompt verbatim, so a static `read_video` guideline sent the agent to a tool that could only refuse. `before_agent_start` therefore edits `toolSnippets` and `toolGuidelines` for the run from the concrete selected model: inject routes keep the stock lines, native routes get one line naming the native tool, and every other model, blocked media, or a disabled or invalid configuration gets none. Pi normalizes these options per run, so nothing leaks between models. A virtual selection keeps the stock lines while enabled and media are not blocked, since its route is unknown until Pi resolves it. A prompt another extension already forced is left alone.

The handler blanks the `read_video` entries (`""` snippet, `[]` guidelines) instead of deleting them. Pi rebuilds the prompt before every later turn of a run by spreading its base `toolSnippets` and `toolGuidelines` under the run's, so a deleted key came back on the second turn: the stock snippet beside the native line, or both stock lines on a model with no video route. Pi's builder skips a blank snippet and an empty guideline list.

The native line is followed by the route's limits rule, because agy drops video without giving a reason. Measured on `gemini-4-neon` on 2026-12-28 with one read per turn: files of 27.5 and 44.4 MiB delivered frames, files of 60.0 and 66.6 MiB returned `omitted: unavailable` at 1 FPS over two seconds. agy keeps one video attachment live: of three parallel reads only the last delivered frames, and an earlier read is replaced by the same notice once a later one lands. The rule therefore says one video window per turn, notes before the next read, and trim or transcode anything over about 45 MB. The ceiling is an observation of agy's current behavior, not a documented limit, so the rule lives in the route table where it can be corrected.

`read_video` on a native route resolves the path, checks it is a non-empty regular file, and returns the pointer without reading or staging it. The `read` guard honors `images.blockImages`, resolves the calling model the same way, and answers with the pointer, `read_video`, or a plain statement that the model has no native video input. Toggling the tool with `setActiveTools` per model was rejected: it changes the live tool set, which other extensions and the user also own, and the bridge refreshes agy's copy of the prompt only on the next plain turn.

Not enforceable here: `images.blockImages` withholds the pointer but agy can still open the file, and on the bridge's `stream-json` engine a native read is re-run as Pi `read` for display after agy already executed it, so the guard shows a blocked card.

## Configuration

[[proper-video/payload.ts#loadConfig]] reads `proper-video.json` from Pi's active agent directory on each tool call and request so edits apply without `/reload`.

Configuration supports `enabled`, `defaults`, `maxFileBytes` (default 25 MiB, ceiling 100 MiB), `maxRunBytes` (default 40 MiB, ceiling 100 MiB, at least `maxFileBytes`), and ordered `rules` (`{ models, allow }`, applied on wire routes and native agent routes) using case-insensitive `provider/id` or bare `id` `*` globs with `!` exclusions where the last matching rule wins. The 25 MiB and 40 MiB defaults bound V8 `JSON.stringify` UTF-16 widening and WebSocket frame copies well below V8's string limit.

A missing file yields the built-in defaults. All other filesystem read errors (`EISDIR`, `ENOTDIR`, `EACCES`, `ELOOP`), unknown keys, out-of-range caps, exclusion-only rule lists, and invalid JSON raise `ConfigError`, fail closed (keeping the plain `read` video guard active), and notify once per distinct message per session. Missing settings APIs or `images.blockImages === true` block staging and injection fail-closed.

## File validation and container sniffing

[[proper-video/media.ts#loadVideoFile]] validates, sniffs, budgets, and reads each clip from a single file descriptor opened with `O_NONBLOCK` so FIFOs and device nodes cannot block a worker thread before `fstat`.

[[proper-video/media.ts#sniffVideoContainer]] inspects magic bytes rather than trusting filenames: ISO BMFF `ftyp` video brands (rejecting EOF or oversized `ftyp` headers, HEIF/AVIF image brands in major or compatible tables, and M4A audio-only major brands), classic QuickTime atoms, and strict printable-ASCII RFC 8794 EBML `DocType` parsing to separate `webm` from `matroska`. Every MP4 and MOV container must also contain a valid top-level `moov` box via [[proper-video/media.ts#readIsoMetadata]] so incomplete unplayable recordings fail fast. Route MIME mapping sends `video/mov` on `google-interactions` and `video/quicktime` on `cliproxyapi-codex-responses`, and rejects `.mkv` on `google-interactions` before reading the payload.

For MP4 and MOV containers, [[proper-video/media.ts#readIsoMetadata]] walks bounded box headers with positional seeks (handling `moov` after `mdat`, 32-bit, 64-bit, and EOF box sizes, and `mvhd` v0/v1) and compares estimated token cost (~75 tokens/s on Gemini Interactions, ~300 tokens/s on CLIProxyAPI Responses) plus pending unbilled clips against `contextWindow - reserveTokens` (resolved from per-model and global `compaction.reserveTokens` settings). Unknown durations and post-compaction `tokens: null` readings remain advisory. Positional chunked reads verify unchanged file size at completion.

## Run-scoped store and compaction

[[proper-video/video.ts#VideoStore]] keeps base64 payloads inside the extension factory closure for the active agent run only and never writes video bytes to session JSONL.

Pi serializes mid-run steering messages, `!` bash outputs, custom extension notices, and summaries as `role: "user"`, so wire-level user items cannot mark turn boundaries. Instead, the store clears on `agent_settled`, `before_agent_start` (`messageType === "user"`), `session_start`, `session_tree`, and `session_shutdown`, revokes entries in `message_end` when a finalized `read_video` `toolResult` is marked `isError` (regardless of extension load order), and zeroes `pendingEstimatedTokens` once a non-error assistant reply reports usage for an injected clip. Mid-run steering and automatic retries keep the video; once settled, `proper-video`'s own store is cleared and `cache_warming_decision` returns `{ action: "stop" }` while idle after a video-bearing request. Downstream observers (`proper-compact`'s last-request capture) and provider transports (Codex WebSocket continuation) manage their own buffers independently.

Persisted tool results carry one always-true explanation plus a 128-bit random `[proper-video:<ref>]` marker, and `before_provider_request` never rewrites historical tool text. Loading `proper-video` before `proper-compact` lets `proper-compact` detect active-turn video payloads in `live.verify` and fall back to its transcript summary without a wasted cache-miss request, while later turns pass `undefined` from `proper-video` and restore cached live replay.

## Wire payload injection

[[proper-video/payload.ts#injectVideosIntoPayload]] clones only modified payload paths and binds each staged reference to its originating `read_video` tool call ID so untrusted output or errored calls cannot forge attachments.

On `google-interactions`, string `function_result.result` values on matching non-error `read_video` steps convert to `[{ type: "text", text }, { type: "video", mime_type, data }]`. On `cliproxyapi-codex-responses`, `read_video` `function_call` items are matched to `function_call_output` items by normalized `call_id` (preserving compound `call_id|fc_id` splits), and one synthetic `{ role: "user", content: [input_text, input_video] }` message is inserted immediately after the contiguous run of `function_call_output` and `custom_tool_call_output` items so parallel tool batches are never split. Both paths deduplicate references and are idempotent on repeated calls.

## Guards and error redaction

[[proper-video/media.ts#isVideoPath]] blocks plain `read` on video extensions unless valid configuration disables the package, while [[proper-video/payload.ts#redactVideoDataUrls]] and [[proper-video/payload.ts#redactAssistantErrorFields]] strip echoed base64 video payloads from assistant errors and diagnostics.

The guard's reason is chosen for the calling model's route: call `read_video`, open the file with the agent's native tool, or no native video input. The `read` guard decodes `file://` URLs and leading `@` prefixes, matches video suffixes case-insensitively, and explicitly excludes `.ts`, `.mts`, and `.cts` so TypeScript sources are never blocked. In `message_end`, known staged base64 strings, truncated staged prefixes, `data:video/...;base64,...` URLs, and JSON `"data"` video blobs in any key order are scrubbed from both `errorMessage` and `diagnostics` using an `O(1)`-stack linear character-code scanner that handles multi-megabyte echoes without V8 regex backtracking overflow.

## Packaging

proper-video is an independently installable TypeScript source package targeting Pi 1.9.0+ with repository-level offline verification and release integration.

The published npm tarball ships only runtime sources (`video.ts`, `media.ts`, `payload.ts`), changelog, license, and README; the repository provides offline unit, serializer, live-session, and bundled-loader tests plus strict TypeScript checks.
