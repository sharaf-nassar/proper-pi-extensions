# proper-video

proper-video lets any Pi session ask a question about a local video: `read_video` sends the file and the question to a video-capable model and returns that model's answer as text.

<!-- lat-index
- [[tests]]: Offline container, duration, configuration, wire-request, agent-worker, guard, and bundled-loader verification.
-->

## Architectural boundary

The package is a self-contained TypeScript extension with zero runtime npm dependencies, no external media tools, and no reliance on user skills.

[[proper-video/video.ts#properVideo]] registers the `read_video` tool (`exposure: "model-only"`), a `tool_call` guard on `read`, and a `before_agent_start` handler that keeps the tool's prompt lines truthful. The tool takes `path` and `prompt`. It works like an image generator in reverse: the session model writes the question, a separate model watches the video, and only text comes back. The video never enters the session's context, requests, or JSONL, so the session model does not need video input and nothing is re-sent on later turns. Every call stands alone, which is why the `prompt` description tells the model to put the whole question in it.

An earlier design attached the video to the session model's own request. It worked only when the session model itself accepted video, kept bytes in a run-scoped store with eviction, budgeting and cache-warming rules, and on agent bridges could only tell the model to open the file itself. That design was replaced because the goal is to ask about a video from any session.

## Video model

[[proper-video/video.ts#pickVideoModel]] chooses the model that watches: the one named by `model` in the configuration, else the session's own model when it has a video route, else the first available model that has one.

When the session model cannot watch video, agent routes are tried before wire routes, because an agent chooses its own time windows and frame rate and opens larger files. A configured model that Pi does not have, or that has no video route, is an error that names the configuration file rather than a silent fallback. The side request's token usage is recorded with `pi.appendUsage` under kind `video`, since no session message carries it.

## Video routes

[[proper-video/payload.ts#resolveVideoRoute]] decides how a model can be shown a video: over a wire that Pi serializes, through an agent that opens the file itself, or not at all.

A route needs both a supported `api` and an allowed `{ provider, id }` rule. Wire routes exist for `google-interactions` (built-in rule `gemini-*`) and `cliproxyapi-codex-responses` (built-in rule `cliproxyapi/glm-5.3-flash*`). The agent route exists for `agy-bridge`, the api of `@estebanforge/pi-antigravity-bridge` (built-in rule `gemini-*`, because agy refuses video on its Claude models). Payload shape alone cannot authorize a wire: `openai-responses`, `openai-codex-responses`, and `cliproxyapi-codex-responses` serialize similar bodies while direct OpenAI and ChatGPT Codex endpoints reject `input_video`, so every other `api` fails closed even under wildcard user rules.

## Wire requests

On a wire route the extension sends one side request through `ctx.modelRegistry.complete` and [[proper-video/payload.ts#attachVideoToPayload]] adds the video to its only user message.

The request holds a short system prompt and the caller's question. `onPayload` receives the provider payload Pi serialized and returns a copy with the video appended to the last user item: `{ type: "video", mime_type, data }` in a `user_input` step on `google-interactions`, and `{ type: "input_video", video_url }` with a data URL in a `role: "user"` item on `cliproxyapi-codex-responses`. A payload of any other shape makes `onPayload` throw, so the question is never sent without its video and answered from nothing. `disableContinuation` keeps the side request from replacing the session's own provider conversation state. A provider error is passed through [[proper-video/payload.ts#redactVideoDataUrls]] before it becomes the tool error.

## Agent workers

On an agent route [[proper-video/video.ts#piWorker]] runs the question in a child `pi -p` process that loads only the package providing the model, and the model opens the file with its own tool.

A separate process is required. The bridge serializes turns on one queue and keeps the session's turn open while a Pi tool runs, so a request made in-process from inside `read_video` would wait behind the very turn that is waiting for it. The child is started with `--no-session --no-extensions -e <package> --no-tools` plus the flags that drop skills, context files, prompt templates and themes, so no other extension can rewrite the prompt or the answer. The package path comes from the `sourceInfo` of a command or tool that the package registered in this process, matched by the package name in the route table. The worker's system prompt names the agent's file tool, its video options, and its limits; the user message gives the resolved path, container, size and duration, then the question. The answer is the last assistant message of the child's JSON event stream, and usage is summed over its turns.

There is no other way to place video in agy's context. Probed on agy 1.6.5 and bridge 1.24.7 on 2026-12-28: a Pi tool result carrying an `image` block with a `video/mp4` MIME type does reach agy, but agy writes it to a file and the model then calls `read_file` on that copy, the same call the worker makes on the original.

The worker is not sandboxed. `--no-tools` removes Pi's tools, but agy keeps its own shell and edit tools and has no enforceable read-only mode (`AGY_READONLY` refuses every turn). The system prompt forbids commands and file changes; nothing enforces it.

### Measured agy limits

agy documents none of these; they were measured on 2026-12-28 and live in the route table where they can be corrected.

- **File size:** `read_file` plays a file up to 48 MiB, whatever its content. The same six-second clip padded with a `free` box played at 50,150,000 bytes and returned `omitted: unavailable` at 50,600,000 on `gemini-4-neon`; `gemini-helium` agreed at 47.5 and 49.0 MiB. `read_video` refuses a larger file before starting a worker.
- **One live video:** of three parallel reads only the last delivered frames, and an earlier read is replaced by `omitted: unavailable` once a later one lands. The worker is told to read one window per turn and note what it saw.
- **Frames layer:** a read with only the `audio` layer returned `omitted: unavailable` on a file with sound and failed the whole request with `INVALID_ARGUMENT` on a silent file. The worker is told to always keep `frames` in `ContentLayers`.
- **Containers:** MP4, WebM, MOV and MKV all played, although the tool's own description lists only MP4 and WebM.

## Configuration

[[proper-video/payload.ts#loadConfig]] reads `proper-video.json` from Pi's active agent directory on each tool call so edits apply without `/reload`.

Configuration supports `enabled`, `defaults`, `model` (a `provider/model-id` string split at the first slash), `maxFileBytes` (default 25 MiB, ceiling 100 MiB, applied on wire routes where the file is sent inline as base64), and ordered `rules` (`{ models, allow }`) using case-insensitive `provider/id` or bare `id` `*` globs with `!` exclusions where the last matching rule wins. `defaults: false` drops the built-in rules.

A missing file yields the built-in defaults. All other filesystem read errors (`EISDIR`, `ENOTDIR`, `EACCES`, `ELOOP`), unknown keys, out-of-range caps, exclusion-only rule lists, malformed `model` values, and invalid JSON raise `ConfigError`, make `read_video` refuse, and notify once per distinct message per session.

## File validation and container sniffing

[[proper-video/media.ts#loadVideoFile]] and [[proper-video/media.ts#inspectVideoFile]] validate each clip from a single file descriptor opened with `O_NONBLOCK` so FIFOs and device nodes cannot block a worker thread before `fstat`.

`loadVideoFile` serves wire routes: it applies the per-file cap, validates the container, maps it to the wire's MIME type, and reads the payload with positional chunked reads that verify an unchanged file size. `inspectVideoFile` serves agent routes: the same checks from the header only, because the agent reads the payload itself.

[[proper-video/media.ts#sniffVideoContainer]] inspects magic bytes rather than trusting filenames: ISO BMFF `ftyp` video brands (rejecting EOF or oversized `ftyp` headers, HEIF/AVIF image brands in major or compatible tables, and M4A audio-only major brands), classic QuickTime atoms, and strict printable-ASCII RFC 8794 EBML `DocType` parsing to separate `webm` from `matroska`. Every MP4 and MOV container must also contain a valid top-level `moov` box via [[proper-video/media.ts#readIsoMetadata]], which walks bounded box headers with positional seeks (handling `moov` after `mdat`, 32-bit, 64-bit, and EOF box sizes, and `mvhd` v0/v1) and yields the duration shown in the tool result. Wire MIME mapping sends `video/mov` on `google-interactions` and `video/quicktime` on `cliproxyapi-codex-responses`, and rejects `.mkv` on `google-interactions` before reading the payload.

## Guards

[[proper-video/media.ts#isVideoPath]] blocks plain `read` on video extensions and sends the model to `read_video`, and the prompt advertises the tool only when it can answer.

The `read` guard decodes `file://` URLs and leading `@` prefixes, matches video suffixes case-insensitively, and excludes `.ts`, `.mts`, and `.cts` so TypeScript sources are never blocked. It stays active under an invalid configuration or blocked media, naming that reason instead of the tool, and steps aside only when a valid configuration disables the package. `images.blockImages` refuses `read_video` before any file is opened or model contacted.

`before_agent_start` blanks the tool's snippet and guideline when media is blocked, the configuration is invalid or disabled, or no video model is available. The entries are blanked (`""` and `[]`) rather than deleted: Pi rebuilds the prompt before every later turn of a run by spreading its base entries under the run's, so a deleted key returned on the second turn, while Pi's builder skips a blank snippet and an empty guideline list.

## Packaging

proper-video is an independently installable TypeScript source package targeting Pi 1.9.0+ with repository-level offline verification and release integration.

The published npm tarball ships only runtime sources (`video.ts`, `media.ts`, `payload.ts`), changelog, license, and README; the repository provides offline unit, wire-request, agent-worker, guard, and bundled-loader tests plus strict TypeScript checks.
