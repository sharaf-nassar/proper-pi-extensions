# Changelog

## [0.1.1]

On models served by `@estebanforge/pi-antigravity-bridge`, the system prompt now warns about two things agy's `read_file` does without explanation: a video over about 45 MB comes back as `omitted: unavailable`, and only the most recent video read stays visible. The model is told to read one window per turn and to trim or transcode larger files first.

Fixes the `read_video` line returning to the tool list on the second turn of a run for models that cannot use it.

## [0.1.0]

Initial release of proper-video for Pi 1.12.0.

Adds `read_video` (`model-only`, sequential execution), blocks plain `read` on video paths, sniffs MP4, MOV, WebM, and MKV container headers on a single non-blocking file descriptor, estimates MP4/MOV token cost from `moov/mvhd` duration, injects copy-on-write inline video payloads for `google-interactions` (`gemini-*`) and `cliproxyapi-codex-responses` (`cliproxyapi/glm-5.3-flash*`), honors `images.blockImages`, suppresses idle cache warming after video requests, redacts echoed video data URLs from error entries, and clears staged bytes when each run settles.

Gemini models served by `@estebanforge/pi-antigravity-bridge` are told to open video with the agent's own `read_file` tool, and the `read_video` lines in the system prompt now follow the selected model.
