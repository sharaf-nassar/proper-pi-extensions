---
lat:
  require-code-mention: true
---
# Verification

Offline tests cover bundled virtual-module loading, container sniffing, ISO duration and file guards, configuration and route resolution, wire requests, the video model choice, agent workers, and guards.

## Bundled loading

The distributed runtime sources load in an isolated directory using only Pi's public virtual modules.

Registration sets `read_video` to `model-only` and attaches exactly the `tool_call` and `before_agent_start` hooks, with no slash commands.

## Container sniffing

Magic-byte sniffing distinguishes MP4, QuickTime MOV, WebM, and Matroska MKV while rejecting incomplete, corrupted, or non-video containers.

Checks verify `ftyp` `qt  ` and classic `moov` atoms, mandatory `moov` presence on both MP4 and MOV, rejection of EOF/oversized `ftyp` headers, HEIF/AVIF major or compatible brands, M4A audio major brands, non-ASCII EBML `DocType` bytes, and spoofed text files, plus route-specific MIME mapping.

## ISO duration and file guards

Positional box walking parses MP4 and MOV durations, and both the full load and the header-only inspection reject unusable paths before any payload allocation.

Cases cover 32-bit, 64-bit, EOF-metadata (`moov` after `mdat`), and `mvhd` v0/v1 headers, malformed box sizes, zero timescales, header-only inspection returning path, container and duration without data, the per-file byte cap, directory, empty and missing files, `@`, `~/`, `file://`, and macOS narrow no-break space paths, and exclusion of `.ts`, `.mts`, and `.cts` from `isVideoPath`.

## Configuration and route authorization

Configuration loading validates limits, the `model` reference, and ordered model rules while failing closed on unsupported apis and scrubbing multi-megabyte error echoes in `O(1)` stack.

Tests verify missing-file defaults, `model` parsing at the first slash and rejection of malformed values, `*` wildcards and `!` exclusions, `ConfigError` on unreadable files, unknown keys (including the removed `maxRunBytes`), or out-of-range caps, wire routes for Gemini Interactions and CLIProxyAPI GLM, no route when disabled, strict denial of direct `openai-responses` and `openai-codex-responses` even under wildcard rules, and linear redaction of 35M-char data URLs, reordered, escaped or truncated JSON video echoes, and a known payload echoed whole or cut short.

## Wire requests

A real AgentSession with offline SSE transports and the real `@earendil-works/pi-ai` serializers verifies that the question and the video leave in one side request and only text returns.

Cases cover a Claude session asking a configured Gemini model, the exact `user_input` step with text and video on Interactions and the exact `role: "user"` item with `input_video` on Responses, the answer reaching the session as tool text with model, container, size and duration, no base64 in any session request or in the session JSONL, a recorded `video` usage entry, a second call sending its own single-turn request, MOV and MKV MIME types on Responses, MKV refused on Interactions, and the configured per-file cap. A unit test covers appending to the last user item without mutating the input, a bare-string user turn, and every unrecognized payload shape returning undefined.

## Video model

Sessions on different models verify which model is asked and that a bad configuration is explained instead of silently replaced.

Cases cover a video-capable session model being asked itself in a separate single-turn request, a session model without video getting the agent route ahead of the available wire routes, a configured model Pi does not have, a configured model with no video route, and the tool's prompt lines disappearing when no model can answer.

## Agent workers

A real AgentSession on a stand-in `agy-bridge` provider with an injected worker verifies what a worker is asked and that unusable files never reach one.

Cases cover rule evaluation (Gemini allowed, Claude denied, user allow and deny rules), a session that itself runs on the bridge model, the worker request's package, model, working directory, system prompt (file tool, options, limits) and user message (resolved path, description, question), the answer and its header as a non-error result, rejection of non-video and missing files, refusal of a file one byte over the route ceiling without starting a worker, no video bytes in any request, a worker failure surfacing as the tool error, Claude on the same bridge being served by Gemini, and the real worker refusing to start when the model's package is not loaded.

## Guards

Failure and refusal paths verify that no video bytes reach the session and that each blocked state names its own reason.

Cases cover a provider error echoing the data URL being redacted, `read` on a video path being sent to `read_video` while `.ts` files read normally, a missing file, a disabled configuration (refusal, no prompt lines), an invalid configuration (refusal, guarded `read`, one notice), and `images.blockImages` (refusal from both tools, no prompt lines, no request to any video model).
