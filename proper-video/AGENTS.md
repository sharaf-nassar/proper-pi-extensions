# proper-video

Independently installable Pi 1.9.0+ extension whose `read_video` tool sends a
local video and a question to a video-capable model and returns the answer as
text, whatever model the session runs on. `video.ts` wires the tool, the model
choice, the side request and the worker, `media.ts` handles non-blocking
single-fd validation and container/duration parsing, and `payload.ts` owns
configuration, route resolution, payload attachment, and redaction. No build
step, no runtime npm dependencies, and no media binaries.

## Development

Use Beads from the repository root. Read and maintain
`../lat.md/proper-video/`, then run `lat check`.

```bash
npm test
npm run typecheck
npm run test:coverage
```

## Invariants

- The video never enters the session: not its context, not its provider
  requests, not its JSONL. `read_video` returns text only, and echoed video
  data is redacted from errors.
- Each call is one independent request. Do not add state that makes a later
  call depend on an earlier one.
- Never send the question without the video: `onPayload` must throw when it
  cannot attach, and it must return a copy rather than mutate the payload.
- Resolve routes by physical `{ provider, api, id }`, never by model regex or
  payload shape alone. Direct `openai-responses` and `openai-codex-responses`
  must remain denied even under wildcard user rules.
- Never call an agent-bridge model in-process from the tool. The bridge runs
  one turn at a time and the session's turn is waiting on the tool, so the
  call would queue behind itself. Use the child Pi worker, loaded with only
  the model's own package.
- Open files with `O_NONBLOCK` before `fstat`, use positional reads bounded to
  `stat.size`, verify container magic bytes rather than trusting extensions, and
  never block `.ts`, `.mts`, or `.cts` in the `read` guard.
- Advertise the tool in the prompt only when it can answer, and blank its
  prompt entries instead of deleting them.
- Offline tests must not read user credentials, start a real worker, or make
  live network calls.

## Release

Use the root package-scoped release workflow.
Do not install globally, publish, or configure trust as part of development.
