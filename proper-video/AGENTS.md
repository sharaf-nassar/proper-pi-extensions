# proper-video

Independently installable Pi 1.9.0+ extension that enables ephemeral native
inline video input for supported models (`google-interactions` and
`cliproxyapi-codex-responses`) and points agent-bridge models (`agy-bridge`) at
their own file tool. `video.ts` wires the extension lifecycle,
`media.ts` handles non-blocking single-fd validation and container/duration
parsing, and `payload.ts` owns configuration, route authorization, and pure
copy-on-write payload injection. No build step, no runtime npm dependencies, and
no external binaries.

## Development

Use Beads from the repository root. Read and maintain
`../lat.md/proper-video/`, then run `lat check`.

```bash
npm test
npm run typecheck
npm run test:coverage
```

## Invariants

- Never mutate `event.payload` in place and never rewrite historical tool-result
  text on the wire. Persist one truthful tool-result summary upfront and return
  `undefined` from `before_provider_request` when no active run attachment is
  injected.
- Load `proper-video` before `proper-compact` when both are installed, so
  active-turn video requests cleanly reject cached replay without poisoning
  later turns.
- Authorize injection by physical `{ provider, api, id }` plus wire shape, never
  by model regex or payload shape alone. Direct `openai-responses` and
  `openai-codex-responses` must remain denied even under wildcard user rules.
- Keep staged base64 inside a closure-local store per host instance and clear it
  on `agent_settled`, `before_agent_start` (`messageType === "user"`),
  `session_start`, `session_tree`, and `session_shutdown`. Never write base64 to
  session JSONL, and redact echoed video data URLs from assistant error entries.
- Open files with `O_NONBLOCK` before `fstat`, use positional reads bounded to
  `stat.size`, verify container magic bytes rather than trusting extensions, and
  never block `.ts`, `.mts`, or `.cts` in the `read` guard.
- Every line a model sees about video (system prompt, `read_video` result,
  `read` guard) must be true for that model's route: inject, native agent
  tool, or none. Agent bridges forward Pi's system prompt verbatim. Never stage
  bytes or toggle active tools on a native route.
- Offline tests must not read user credentials or make live network calls.

## Release

Use the root package-scoped release workflow.
Do not install globally, publish, or configure trust as part of development.
