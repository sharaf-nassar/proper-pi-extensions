# proper-video

[Pi](https://pi.dev) restricts model input to text and images. Video-capable
models cannot inspect local screen recordings or repro clips out of the box,
and calling `read` on a video dumps binary text into the conversation.

proper-video adds a `read_video` tool, blocks plain `read` on video files, and
attaches local video bytes directly to outgoing requests on supported routes.
Video bytes stay in memory only for the active run, are never written to
session JSONL files, and clear once the run settles so later turns do not
re-upload or re-bill the clip.

For models served through an agent bridge that runs its own tools, such as
Gemini via `pi-antigravity-bridge`, proper-video sends no bytes and points the
model at that agent's native file tool instead.

Zero runtime dependencies and no external binaries (no FFmpeg or skill
required).

Requires Pi **1.9.0+** and Node **22.19+**. Tested with Pi **1.12.0**.

## Install

Install an npm release:

```bash
pi install npm:proper-video
```

Or install from the repository root of this checkout:

```bash
pi install ./proper-video
```

Then reload Pi:

```text
/reload
```

Pi supplies the peer packages; `npm install` is needed only for development.

**Load order with `proper-compact`:** load `proper-video` before
`proper-compact`. On a turn carrying a video, `proper-compact` detects the
injected payload before replaying a cached request and falls back to its
transcript summarizer; on the next turn the video is gone and cached replay
resumes normally.

## Usage

Ask about a local video inside an interactive session:

```text
Inspect why the modal flickers in recordings/bug.mp4
```

Do not pass `pi @clip.mp4` on the startup command line: Pi's CLI expands
startup `@file` arguments as UTF-8 text before extensions run.

What happens depends on the active model:

- **Supported wire routes** get `read_video` in the prompt and receive the
  video inline for the active run.
- **Supported agent bridges** are told in the prompt, `read` guard, and
  `read_video` to open the clip directly with the agent's own file tool.
- **All other models** get no video instructions in the prompt; plain `read` on
  a video is still blocked so binary data does not pollute context.

A virtual selection such as `llm-router/auto` keeps the generic `read_video`
instructions until routed (unless disabled or media is blocked).

## Supported models

| Provider / API | Built-in enabled models | Containers |
| --- | --- | --- |
| `google-interactions` (for example `google-ai-ultra`) | `gemini-*` | MP4, MOV, WebM |
| `cliproxyapi-codex-responses` (`cliproxyapi`) | `cliproxyapi/glm-5.3-flash*` | MP4, MOV, WebM, MKV |

Direct OpenAI Responses (`openai-responses`), ChatGPT Codex
(`openai-codex-responses`), Anthropic (`anthropic-messages`), and OpenAI Chat
Completions (`openai-completions`) do not accept these inline video shapes and
stay denied even under wildcard configuration rules.

### Agent bridges

Some providers hand the whole turn to another agent that keeps its own
conversation and tools. Pi never builds an HTTP request for them, so there is
nothing to attach video bytes to. When that agent can open local video itself,
proper-video points the model straight to that tool:

| Provider / API | Built-in enabled models | Native tool guidance |
| --- | --- | --- |
| `agy-bridge` (`antigravity/*` from `@estebanforge/pi-antigravity-bridge`) | `gemini-*` | Native `read_file` with `VideoOptions` (FPS, time range, frames/audio) |

Other models behind the same bridge (such as its Claude models, which do not
accept video) receive no video guidance.

## Behavior

- **Content validation.** Files are checked by container headers rather than
  extension. Image-only HEIF/AVIF, audio-only M4A, empty files, directories,
  special files, and incomplete recordings fail fast before full reads. The
  `read` guard blocks common video extensions case-insensitively and leaves
  TypeScript files (`.ts`, `.mts`, `.cts`) untouched.
- **Size and context budgets.** Defaults cap each clip at **25 MiB** and total
  staged video per run at **40 MiB** (configurable up to **100 MiB**). For MP4
  and MOV files, duration is read from the container to estimate token cost
  (~75 tokens/s on Gemini Interactions, ~300 tokens/s on CLIProxyAPI GLM)
  against remaining context room before compaction.
- **Active-run lifetime.** Staged clips stay attached across mid-run steering
  and automatic retries, then clear once the run settles, on new user prompts,
  tree navigation, or session shutdown. Idle cache warming is suppressed after
  a video request so the clip is not kept warm unnecessarily.
- **No base64 in session history.** Only lightweight metadata (`path`,
  `mimeType`, `bytes`, `durationSeconds`) is saved in tool results, and any
  video data echoed back in provider error messages or diagnostics is redacted
  before Pi writes to JSONL.
- **Media blocking.** Honors `images.blockImages: true` across the system
  prompt, `read` guard, `read_video`, and request injection.

## Configuration

Optional configuration lives at
`${PI_CODING_AGENT_DIR:-~/.pi/agent}/proper-video.json` and is re-read on each
call without `/reload`:

```json
{
  "enabled": true,
  "defaults": true,
  "maxFileBytes": 26214400,
  "maxRunBytes": 41943040,
  "rules": [
    { "models": ["cliproxyapi/gemini-*"], "allow": true },
    { "models": ["google-ai-ultra/gemini-3.5-flash-lite"], "allow": false }
  ]
}
```

- `enabled` (boolean, default `true`): turns `read_video`, the `read` guard,
  and payload injection on or off.
- `defaults` (boolean, default `true`): enables the built-in `gemini-*` (on
  `google-interactions` and `agy-bridge`) and `cliproxyapi/glm-5.3-flash*`
  rules before `rules`.
- `maxFileBytes` (integer, default `26214400`, ceiling `104857600`): maximum
  raw file size per `read_video` call.
- `maxRunBytes` (integer, default `41943040`, ceiling `104857600`): maximum
  combined raw bytes staged during one agent run (`>= maxFileBytes`).
- `rules` (array): ordered model overrides evaluated on supported wire APIs and
  agent bridges. Patterns match `provider/id` or bare `id` case-insensitively
  with `*` wildcards and `!` exclusions; the last matching rule wins.

Invalid configuration fails closed (keeping the `read` guard active) and
reports each distinct error once per session.

## Subagents

Background `pi-subagents` runs discover installed packages automatically. For
foreground subagents (which disable ambient package discovery), add the
installed `proper-video` directory to
`subagents.defaultSubagentOnlyExtensions` in `settings.json` and include
`read_video` in any restricted agent tool allowlist.

## Limits

- Startup CLI `@clip.mp4` arguments are read as text by Pi before extensions
  load; reference videos inside the session instead.
- On agent bridges (`agy-bridge`), the remote agent enforces its own size,
  format, and context limits; `maxFileBytes`, `maxRunBytes`, and token
  estimates do not apply.
- agy's `read_file` returns `omitted: unavailable` with no reason for a video
  over about 45 MB, and keeps only the most recent video read visible to the
  model. proper-video tells the model to read one window per turn and to trim
  or transcode larger files first. These numbers were measured on
  `gemini-4-neon` and can change with agy.
- On agent bridges, `images.blockImages: true` withholds all video guidance but
  cannot stop the external agent from opening a file with its own tool.
- On `pi-antigravity-bridge`'s `stream-json` engine, a native video read can
  display a blocked `read` card in Pi even though the agent saw the video.
- If another extension replaces the whole system prompt before `proper-video`
  runs, the prompt keeps whatever lines that extension rendered; `read_video`
  and the `read` guard still respond accurately per model.

## Development

```bash
npm install
npm test
npm run typecheck
npm run test:coverage
```
