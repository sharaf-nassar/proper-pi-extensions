# proper-video

[Pi](https://pi.dev) restricts model input to text and images, so a session
cannot look at a screen recording or a repro clip, and calling `read` on a
video dumps binary text into the conversation.

proper-video adds a `read_video` tool that works the way an image generator
does, in reverse: the session model gives it a video file and a question, a
video-capable model watches the file, and the answer comes back as text. It
works whatever model the session runs on, because the session model never
receives the video.

```text
read_video({ path: "recordings/bug.mp4", prompt: "When does the modal start to flicker, and what is on screen just before?" })
```

Zero runtime dependencies and no media tools (no FFmpeg or skill required).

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

## Usage

Ask about a local video inside a session:

```text
Why does the modal flicker in recordings/bug.mp4?
```

The session model calls `read_video` with the path and a prompt of its own
wording. Every call is answered on its own, with no memory of earlier calls,
so follow-up questions send the video again with a new prompt.

Do not pass `pi @clip.mp4` on the startup command line: Pi's CLI expands
startup `@file` arguments as UTF-8 text before extensions run.

## Which model watches

1. The model named by `model` in the configuration, if set.
2. Otherwise the session's own model, when it can watch video.
3. Otherwise the first video-capable model Pi has, preferring agent bridges.

Set `model` to pin one, for example `"antigravity/gemini-4-neon"`.

## Supported video models

| Provider / API | Built-in enabled models | How the video gets there | Containers | File size |
| --- | --- | --- | --- | --- |
| `agy-bridge` (`antigravity/*` from `@estebanforge/pi-antigravity-bridge`) | `gemini-*` | A separate Pi worker runs the model, which opens the file with agy's `read_file` | MP4, MOV, WebM, MKV | up to 48 MiB |
| `google-interactions` (for example `google-ai-ultra`) | `gemini-*` | Sent inline with the question in one request | MP4, MOV, WebM | `maxFileBytes` (default 25 MiB) |
| `cliproxyapi-codex-responses` (`cliproxyapi`) | `cliproxyapi/glm-5.3-flash*` | Sent inline with the question in one request | MP4, MOV, WebM, MKV | `maxFileBytes` (default 25 MiB) |

A model on an agent bridge chooses its own time windows, frame rate (up to 24
FPS), resolution, and audio or transcript layers, and can read the file several
times to answer one question. That suits long recordings and questions about
fast motion. A model on an inline route receives the whole file once.

Direct OpenAI Responses (`openai-responses`), ChatGPT Codex
(`openai-codex-responses`), Anthropic (`anthropic-messages`), and OpenAI Chat
Completions (`openai-completions`) do not accept these inline video shapes and
stay denied even under wildcard configuration rules. Claude models behind the
Antigravity bridge do not accept video either.

## Behavior

- **Content validation.** Files are checked by container headers rather than
  extension. Image-only HEIF/AVIF, audio-only M4A, empty files, directories,
  special files, and incomplete recordings fail fast. The `read` guard blocks
  common video extensions case-insensitively and leaves TypeScript files
  (`.ts`, `.mts`, `.cts`) untouched.
- **Nothing enters the session but text.** The video is sent in a side request
  or opened by a worker. It is never added to the session's context, requests,
  or JSONL, and video data echoed in a provider error is redacted.
- **Usage is recorded.** The video model's token usage is added to the
  session's totals under the kind `video`.
- **Truthful prompt.** The tool is advertised only when it can answer: not when
  it is disabled, when media is blocked, or when Pi has no video-capable model.
- **Media blocking.** `images.blockImages: true` refuses `read_video` before
  any file is opened.

## Configuration

Optional configuration lives at
`${PI_CODING_AGENT_DIR:-~/.pi/agent}/proper-video.json` and is re-read on each
call without `/reload`:

```json
{
  "enabled": true,
  "defaults": true,
  "model": "antigravity/gemini-4-neon",
  "maxFileBytes": 26214400,
  "rules": [
    { "models": ["cliproxyapi/gemini-*"], "allow": true },
    { "models": ["google-ai-ultra/gemini-3.5-flash-lite"], "allow": false }
  ]
}
```

- `enabled` (boolean, default `true`): turns `read_video` and the `read` guard
  on or off.
- `defaults` (boolean, default `true`): enables the built-in `gemini-*` (on
  `google-interactions` and `agy-bridge`) and `cliproxyapi/glm-5.3-flash*`
  rules before `rules`.
- `model` (`"provider/model-id"`, default unset): the model that watches every
  video. It must be one Pi has and one the rules allow.
- `maxFileBytes` (integer, default `26214400`, ceiling `104857600`): maximum
  file size on inline routes.
- `rules` (array): ordered overrides for which models count as video-capable,
  evaluated on the supported APIs only. Patterns match `provider/id` or bare
  `id` case-insensitively with `*` wildcards and `!` exclusions; the last
  matching rule wins.

Invalid configuration makes `read_video` refuse (the `read` guard stays
active) and reports each distinct error once per session.

## Subagents

Background `pi-subagents` runs discover installed packages automatically. For
foreground subagents (which disable ambient package discovery), add the
installed `proper-video` directory to
`subagents.defaultSubagentOnlyExtensions` in `settings.json` and include
`read_video` in any restricted agent tool allowlist.

## Limits

- Startup CLI `@clip.mp4` arguments are read as text by Pi before extensions
  load; reference videos inside the session instead.
- A question to an agent-bridge model starts a separate `pi` process with only
  the bridge loaded. Expect roughly 10 seconds of overhead, and minutes for a
  question that needs many reads of a long recording.
- That worker is told not to run commands or change files, but agy has no
  enforceable read-only mode, so this is an instruction and not a sandbox.
- agy's `read_file` plays files up to 48 MiB and returns nothing useful above
  that, so `read_video` refuses a larger file and says to cut or re-encode it.
  This was measured on agy 1.6.5 and can change with agy.
- Inline routes send the whole file at the provider's default sampling; there
  is no time-window or frame-rate control there.

## Development

```bash
npm install
npm test
npm run typecheck
npm run test:coverage
```
