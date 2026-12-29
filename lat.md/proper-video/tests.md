---
lat:
  require-code-mention: true
---
# Verification

Offline tests cover bundled virtual-module loading, container sniffing, ISO duration and budgets, configuration and route authorization, real provider serialization, and live AgentSession run lifecycles.

## Bundled loading

The distributed runtime sources load in an isolated directory using only Pi's public virtual modules.

Registration sets `read_video` to `model-only` and `sequential` and attaches the lifecycle hooks without slash commands.

## Container sniffing

Magic-byte sniffing distinguishes MP4, QuickTime MOV, WebM, and Matroska MKV while rejecting incomplete, corrupted, or non-video containers.

Checks verify `ftyp` `qt  ` and classic `moov` atoms, mandatory `moov` presence on both MP4 and MOV, rejection of EOF/oversized `ftyp` headers, HEIF/AVIF major or compatible brands, M4A audio major brands, non-ASCII EBML `DocType` bytes, and spoofed text files, plus route-specific MIME mapping.

## ISO duration and budgets

Positional box walking parses MP4 and MOV durations and enforces pre-flight token and byte budgets before full-file allocation.

Cases cover 32-bit, 64-bit, EOF-metadata (`moov` after `mdat`), and `mvhd` v0/v1 headers, malformed box sizes, zero timescales, per-file and per-run byte caps, `@`, `~/`, `file://`, and macOS narrow no-break space paths, and exclusion of `.ts`, `.mts`, and `.cts` from `isVideoPath`.

## Configuration and route authorization

Configuration loading validates limits and ordered model rules while failing closed on unsupported wire APIs and scrubbing multi-megabyte error echoes in `O(1)` stack.

Tests verify missing-file defaults, `*` wildcards and `!` exclusions, `ConfigError` on unreadable files, unknown keys, or out-of-range caps, strict denial of direct `openai-responses` and `openai-codex-responses` even under wildcard rules, and linear redaction of 35M-char data URLs, reordered/escaped/truncated JSON video echoes, and assistant diagnostics.

## Real provider serialization

Real `@earendil-works/pi-ai` Google Interactions and OpenAI Codex Responses serializers receive copy-on-write video attachments bound to their originating tool call ID without mutating input objects.

Cases cover string `function_result.result` conversion, compound `call_id|fc_id` parallel tool-output batches, skipping errored or mismatched-ID `read_video` outputs and forged markers in other tools, idempotency on repeated passes, and rejection of mismatched wire payloads.

## Native agent routes

A real AgentSession on a stand-in `agy-bridge` provider verifies that bridge models are pointed at the agent's own file tool and that the prompt lines follow the model.

Cases cover rule evaluation (Gemini allowed, Claude denied, user deny and allow rules, never an inject route), the native line and its limits rule replacing the stock lines for Gemini on the first and on a later turn of the same run, the `read` guard and `read_video` both returning the pointer with the resolved path, rejection of missing, directory, and empty paths, no bytes in any request, Claude on the same bridge getting no lines on any turn and truthful refusals, the stock lines returning on an inject route in the same session, and blocked media withholding the pointer in the prompt, `read` guard, `read_video`, and virtual-selection prompts.

## Live sessions and run lifecycle

A real AgentSession with offline SSE transports verifies active-run injection, settle eviction, virtual routing, token budgeting, error redaction, and reload behavior.

Cases verify MP4 and WebM wire blocks, `agent_settled` eviction before a new prompt, mid-run steering retention, mid-run switch to an unsupported model, virtual `pi-virtual` routing and ambiguous-ID denial, multi-clip token budgeting without double-counting reported usage, `tool_result` error revocation on Responses, `read` blocking under invalid config while allowing `.ts` reads, a double-loaded copy staying inert, `session_tree`, a late `enabled: false`, `session.reload()`, `images.blockImages`, and zero base64 in disk JSONL.
