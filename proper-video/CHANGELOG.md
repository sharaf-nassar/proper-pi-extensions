# Changelog

## [0.2.0]

`read_video` now answers questions about a video instead of attaching it to the session model. Give it a path and a prompt: a video-capable model watches the file and its answer comes back as text. This works from any session, including ones on models that cannot take video.

### Highlights

- **Works on every session model** - The video goes to a separate video model, so Claude and GPT sessions can ask about a recording too.
- **Gemini through the Antigravity bridge** - The question runs in a separate Pi worker where Gemini opens the file itself, picks its own time windows and frame rate, and reads as often as the question needs.
- **Pick the video model** - Set `"model": "provider/model-id"` in `proper-video.json`. Unset, the session's own model is used when it can watch video, otherwise the first one Pi has that can.
- **Nothing but text in the session** - The video no longer enters the session's context or requests, so it is not re-sent or re-billed on later turns. Its usage is added to the session totals.

### Breaking changes

- `read_video` requires a `prompt` argument.
- `maxRunBytes` is removed from `proper-video.json`; delete the key if you set it.
- Files over 48 MiB are refused for Antigravity models, which cannot open them.

## [0.1.0]

Initial release of proper-video for Pi 1.12.0.

Adds `read_video` (`model-only`, sequential execution), blocks plain `read` on video paths, sniffs MP4, MOV, WebM, and MKV container headers on a single non-blocking file descriptor, estimates MP4/MOV token cost from `moov/mvhd` duration, injects copy-on-write inline video payloads for `google-interactions` (`gemini-*`) and `cliproxyapi-codex-responses` (`cliproxyapi/glm-5.3-flash*`), honors `images.blockImages`, suppresses idle cache warming after video requests, redacts echoed video data URLs from error entries, and clears staged bytes when each run settles.

Gemini models served by `@estebanforge/pi-antigravity-bridge` are told to open video with the agent's own `read_file` tool, and the `read_video` lines in the system prompt now follow the selected model.
