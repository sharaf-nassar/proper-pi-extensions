# Verification

The proper-llm-router package uses Node's built-in test runner for offline compatibility fixtures and an executable offline smoke for integrated routing logic.

## Harness structure

`npm run test:unit` runs `test/*.test.ts`, while `npm run test:smoke` runs `smoke.ts`. Both use Node's experimental TypeScript type stripping; `npm test` runs them in that order. Unit tests include a no-CPA provider route and conditional config UI.

`smoke.ts` points `HOME` at a temporary directory, imports the extension and its public pure functions, runs deterministic assertions, then calls one integrated route with an injected Pi model snapshot and judge runner. The harness verifies that `exemplarsPath` resolves beside the moved extension, accepts an optional CLI task, and requires non-empty verdict fields without credentials or network access.

The temporary home keeps the user's `llm-router.json` out of every fixture. Selecting a different `PI_CODING_AGENT_DIR` after module import must redirect both reads and writes, preserve the original profile and create a private settings file. Saving through a symlink updates its existing target or fails without replacing a dangling link. The input and config handlers read that file directly, so a personal fallback or override would otherwise decide whether the smoke passes.

## Quota aggregation fixtures

The quota fixtures verify lane averaging and fail-open handling for missing data.

They cover model-specific Claude usage overriding lower general usage, shared Codex account usage blocking all Codex arms, no-data producing no blocked arms, averages above and below configured thresholds, and the difference between average usage and any-account-under logic. No fixture lands exactly on the threshold.

These assertions exercise `quotaBlockedArms()`.

## Usage rate-limit fixture

The usage rate-limit fixture verifies that a definitive upstream 429 blocks the exhausted account's lane instead of disabling the threshold gate.

`test/quota-rate-limit.test.ts` runs the real `armAvailability()` path with an injected Pi model snapshot and CPA management responses stubbed at the external boundary. A Claude usage 429 must make Claude arms unavailable at an 80% threshold while leaving Codex arms available. This includes CPA overrides targeting dotted and dashed Claude 5.6 IDs in Codex slots, but does not block direct Anthropic targets.

`test/quota-burst-throttle.test.ts` covers the burst-throttle variant in its own file because `armAvailability()` caches usage in module state and each test file gets its own process. A Codex usage body with `allowed: false` and `limit_reached: true` but only 70% window usage must block Codex arms at an 80% threshold while leaving Claude arms available.

## Judge fast fixture

The judge fast fixture verifies that `judge.fast` controls the `service_tier` field on the judge request.

`test/judge-fast.test.ts` asserts the loaded default is off, then invokes the real input handler with authenticated CPA models and a stubbed `modelRegistry.complete()`. It rejects every raw fetch, verifies the unqualified judge resolves under `cliproxyapi`, and sends `serviceTier: "priority"` only when fast mode is enabled.

It runs the judge under both `cliproxyapi-codex-responses` and `openai-codex-responses` and requires `toolChoice: "required"` for each, pinning the suffix match that covers every provider flavour of the Codex Responses API.

The same runs require the configured effort in both `reasoningEffort` and `reasoning`, because CLIProxyAPI's provider implements only `streamSimple`. A fourth run makes `claude-opus-5-5` the CPA judge and requires `toolChoice: "auto"`, since Claude 5.1 and later reject forced tools through CPA.

## Judge usage fixture

The judge usage fixture verifies that judge spend reaches Pi's session usage.

`test/judge-fast.test.ts` registers the extension against a pi API that has `appendUsage`, returns a valid verdict carrying usage from a stubbed `modelRegistry.complete()`, and requires exactly one record of kind `llm-router-judge` naming the resolved judge provider and model with that usage.

## Judge failure fixture

A failed judge response cannot select a model, even if it includes a valid tool call. Record usage for each returned response.

`test/judge-fast.test.ts` checks that a returned or thrown HTTP 401, a 403 or exhausted quota takes the fallback immediately and explains the remedy without exposing provider text. A transient 503 or a missing verdict permits one more attempt.

## Provider payload fixtures

`test/judge-provider-payload.test.ts` drives real Pi serializers through the router input handler. `onPayload` stops before network I/O.

The probes need no credentials and normalize contexts through Pi's public API before serialization. They verify that leading system messages preserve the prompt and `route_model` declaration, not only request options. Responses' forced tool serializes as flat `{ type: "function", name: "route_model" }`.

The built-in Claude Opus and Sonnet 5.6 judges must allow automatic tool choice and preserve the requested effort in the message policy. Anthropic budget thinking reserves answer room and uses automatic tool choice; adaptive models honor their `thinkingLevelMap` effort, and managed-effort models retain the host's adaptive output policy (top-level effort pinned to the cap-safe `low` since Pi 1.5.0) while receiving configured effort in the message policy. Bedrock budget thinking also uses automatic tool choice and reserves answer room. Google fixtures assert supported uppercase thinking levels for Gemini 3 and Gemini 4, including `XHIGH` for an `xhigh` judge effort and the clamped level for a `max` effort the model lacks, and a shared output ceiling large enough for reasoning and the verdict. Explicit `level` and `budget` metadata must override legacy heuristics for Helium, Pro Latest, Gemini 3.1 Pro and a custom budget override. Google AI Ultra fixtures for Hydrogen and Helium require the Interactions payload to carry the lowercase level, that ceiling, and `tool_choice: "any"`; it passes a placeholder `Authorization` header, which that serializer requires before it builds a request.

Two `openai-completions` fixtures cover the Pi 0.87 behavior change: the adapter now defaults `supportsStrictMode` to false for unknown endpoints. Because `route_model` carries `strict:"require"`, a custom judge endpoint without `compat.supportsStrictMode:true` fails before producing a payload and the router falls back visibly. The absent-compat and explicit-false-compat cases both assert that `judgePayload` rejects with the constrained-sampling error message. These fixtures use a non-Claude model ID, because Claude judges never force the tool. The explicit-true-compat case asserts that the payload keeps `strict: true` and uses the nested Chat Completions function shape (`tool_choice: { type: "function", function: { name: "route_model" } }`), which is distinct from the flat Responses form.

The file-level setup saves and deletes `LLM_ROUTER_OFF` and `LLM_ROUTER_ON` before importing the module, restoring them in `after()`. This prevents inherited routing overrides from disabling routing during tests.

## Legacy auth config migration

Legacy router-owned provider auth fields must not survive configuration loading.

`test/judge-fast.test.ts` loads a file containing `judge.baseUrl`, `judge.apiKeyEnv`, and `cpaKeyEnv`, then requires all three fields to be absent from the effective config. This prevents old files from reactivating the removed raw transport.

## Swap fixtures

The swap fixtures build a complete availability map with selected arms marked down.

`availWith()` supports assertions that an available pick stays unchanged, Fable and Astra swap with each other, Sol swaps to Opus, Sonnet and Terra swap with each other, Luna swaps to Haiku, and a request throws when both Fable/Astra or both Terra/Sonnet are unavailable.

These assertions exercise `resolveVerdictModel()` without network calls.

## Sentinel fixtures

The sentinel fixtures verify marker parsing and loose arm-name resolution.

They cover no marker, dotted model IDs, case and whitespace tolerance, seam whitespace collapse, exact arm keys, unique fragments, dated Claude IDs, ambiguous names, unknown names, and every retired arm name resolving to its successor.

These assertions exercise `parseSentinel()` and `resolveArm()`.

## Judge override fixtures

The override fixtures verify prompt replacement and stable arm-slot execution mapping without network calls.

They cover arbitrary target IDs, simultaneous replacement when one target names another source arm, preserved selection keys, unchanged labels for unconfigured slots, a retired arm key overriding its successor slot, overridden target lookup, and default lookup.

These assertions exercise `applyJudgeModelOverrides()` and `judgeModelName()`. They do not exercise live target availability, quota behavior for arbitrary CPA-backed targets, or persistence from the override picker.

## Command pin fixtures

The command fixtures verify that configured slash commands bypass the judge only when their model resolves.

They cover the built-in `/refine` pin, keys with and without `/`, case-insensitive matching, retired model IDs in pin values, nullable effort, invalid models falling through, rejection of prefix matches, and rejection when a command token is not at the start of the prompt.

These assertions exercise `commandPin()` as pure matching logic. They do not prove that the pi input event skips the judge, applies quota swapping, switches the model, or sets thinking effort; those behaviors remain integration-only.

## Exemplar fixtures

The exemplar fixtures verify retrieval thresholds and corpus lifecycle against temporary corpus files.

They cover an overlapping query returning its measured row, an exact corpus prompt excluded as its own answer key, disjoint vocabulary scoring below the relatedness floor, `exemplarNote()` following a changed `exemplarsPath` without a restart, and task text beyond the judge's 4,000-character slice contributing nothing to similarity.

These assertions exercise `ExemplarIndex` and `exemplarNote()`. Malformed corpus handling and in-place file edits remain uncovered.

## Extension-origin input fixture

The extension-origin fixture invokes the registered input handler with the same `/skill:ponytail-audit` message produced by an extension command alias.

It verifies that an extension-origin first input switches away from `llm-router/auto` instead of continuing to the placeholder, and that a second input does not route again after the provider changes. The fixture uses the real input handler with a minimal model registry and pi API; it does not call the judge because the alias is a bare slash command, which is trivial input.

## Config menu fixture

The config-menu fixture registers the extension against a minimal pi API and records the real command handler's select menus.

The non-CPA suite clears inherited `LLM_ROUTER_ON` and `LLM_ROUTER_OFF` before startup and menu tests, then restores both. A session override would insert another row before `Judge` and change the target of keyboard navigation.

It verifies that the top-level menu has one `Judge` entry plus a top-level `Overrides` entry, and that the `Judge` entry opens `Model`, `Effort`, and `Fast` choices. It exits before any picker performs provider work or writes config.

## Non-CPA routing fixture

The non-CPA fixture verifies provider-aware model resolution and one complete first-input route without CPA.

It checks that unqualified duplicate IDs prefer CPA when available, provider-qualified values resolve exactly, GitHub Copilot's dotted `claude-opus-5.5` serves the hyphenated default ID, and direct Anthropic/OpenAI Codex models handle judge selection, availability, pinned commands, and `pi.setModel()` while the judged fixture rejects every raw network request.

For Opus and Sonnet 5.6, real pi-ai catalog entries verify that qualified targets stay on OpenCode, GitHub Copilot, or Cloudflare AI Gateway. Among those providers, bare IDs in either spelling select Copilot when available; when only the two dashed entries remain, the bare dashed ID selects Cloudflare.

It also verifies that the factory registers exactly one `llm-router/auto` virtual model whose router dispatches a stray request to the configured fallback at the selected thinking level, and fails with a named error when the fallback is not authenticated.

## Legacy placeholder migration

The migration fixture verifies that an upgrade removes the manual `llm-router/auto` entry from `models.json` without touching other providers, and defers registration until startup.

Missing and commented files stay unchanged. Both implicit and explicit chat placeholders are removed without dropping image or classifier entries sharing the same ID or their provider configuration. After removal the factory registers nothing; `session_start` refreshes only the `llm-router` provider without network access, registers the virtual model once, reselects it from the stale physical selection, and reports the cleanup. A real offline Pi runtime retains a same-ID classifier and confirms that a shared provider must authenticate for selection; a rejected selection produces an actionable error. Other chat model IDs on the same provider must not trigger a judge call.

## Trivial input fixture

The trivial-input fixture verifies that input a judge cannot usefully rank switches to `fallbackModel` without a judge call.

It drives `isTrivialInput()` with single-letter and numbered choices, yes/no answers, aliases, option sets, two-word acknowledgements, a URL, and a bare command, and requires ordinary task text and commands with arguments to stay judged. It then runs the real input handler against a registry whose `complete()` throws, requiring the fallback switch for an option set and the marker removed from a trivial reply carrying an unknown sentinel.

Image-only inputs with empty or whitespace-only text also switch to the fallback for interactive, RPC, and extension sources, preserving the original attachments. Blank input without images remains unrouted.

## Masked prompt fixture

The masked prompt fixture verifies which text one terminal input adds to a secret.

`test/non-cpa.test.ts` calls `maskedText()` directly. A plain character passes through, a shifted key decodes from both its xterm `modifyOtherKeys` and Kitty CSI-u forms, a bracketed paste loses its markers and control characters, and an arrow key adds nothing.

## Non-CPA config fixture

The non-CPA config fixture verifies that CPA-only controls disappear when Pi has no authenticated `cliproxyapi` model.

It records the real `/llm-router-config` menu, requires quota and management-key actions to be absent, opens the JSON editor, and requires `cpaBase`, quota, and management-key fields to be omitted. With an authenticated CPA model, saving unrelated JSON changes must neither display nor erase the management key. The TUI picker case proves Up wraps from the first menu entry to `Done`, and Enter accepts the stored direct judge model and `off` fast setting rather than the first displayed choice.

## Startup and resume fixture

The startup fixture uses Pi's real persisted `SessionManager` to simulate CLI `-c`/`--session` startup.

A loaded conversation retains its restored model despite `reason: "startup"`; an empty session and one carrying only stale model and system-prompt metadata arm `llm-router/auto`.

## Routing switch fixture

The routing switch fixture verifies the global config flag and the per-session environment override through the real menu handler and event hooks.

It disables routing from an armed session and requires the first menu entry to be the global switch, the file to store `enabled: false`, the session to move to the fallback, startup to stop forcing `llm-router/auto`, and sentinel help to disappear. It then enables routing for the session and requires `LLM_ROUTER_ON=1`, the file still disabled, the session re-armed, and startup and sentinel help active again. The enabled hook writes sentinel guidance into a structured section without returning a full prompt or setting `forceSystemPrompt`. A pre-existing opaque replacement keeps its text and receives the guidance directly. Finally it clears the session override and re-enables globally, requiring the session entry to disappear.

## Ultra compatibility fixtures

`test/ultra-thinking.test.ts` exercises the reload-safe prototype helpers against fake classes without editing pi internals. Its payload check imports the Pi runtime resolved in the package lock, currently 1.12.0.

It verifies the shared thinking-level list ends in `ultra`, model capability filtering requires a non-empty `thinkingLevelMap.ultra`, native available-level discovery appends `ultra` only for supported models, unsupported transitions clamp to the highest available level, repeated installation does not stack patches, and the editor border reuses pi's maximum-effort theme color. A resolution fixture asserts the module-load shim reached the pinned runtime's real `AgentSession` and `Theme` classes through the public package export — the global patch markers are present and reinstallation takes the idempotent no-op path. A second fixture captures Pi's bundled OpenAI Responses payload before network I/O and verifies the model mapping sends `reasoning.effort: "ultra"`.

The fixture does not instantiate a complete `AgentSession`, settings selector, or interactive mode. A host-process smoke check is still required when pi renames the exported classes or their thinking-level methods.

## Current model catalog

`test/model-catalog.test.ts` verifies all eight current arm keys, default model IDs, and routing through direct providers and CPA.

Every arm must appear in the judge menu and rubric and execute without a swap when available. Opus and Sonnet 5.6 execution overrides preserve the original selection keys and swap partners; inherited object properties cannot name arms. Terra additionally exercises command pins, provider-qualified overrides, and a missing-model swap to Sonnet. The old GPT-5.6 Terra name retains its Sol successor. Corpus keys must all be current arms, with no invented Terra measurements. The smoke covers Terra's aliases, ambiguous GPT-6.1 fragments, Codex quota blocking, reciprocal Sonnet swaps, and failure when both are unavailable.

## Offline integrated route

The final smoke check runs the complete rubric, exemplar, injected judge, registry availability, optional quota logic, and swap path.

Its default task is a README typo. Passing a CLI argument replaces that task. The script injects eight CPA-backed registry targets plus a deterministic judge result, then prints the full verdict as formatted JSON after validating required fields.

This route uses built-in defaults. A personal `judgeModelOverrides` entry naming a model outside the injected snapshot would otherwise mark that arm unavailable and fail the check for reasons unrelated to the code.

The harness performs no provider call and owns no credential. Pi runtime integration is covered separately by the input-handler fixtures that stub `modelRegistry.complete()` and reject raw network access.

## Strict validation

Strict compiler, lint, and coverage checks prevent new dynamic-data shortcuts from weakening router guarantees.

`npm run typecheck` enables strict mode, exact optional properties, unchecked-index diagnostics, unused checks, fallthrough checks, and no-emit compilation. Development dependencies follow latest coding-agent, pi-ai, and TUI releases, with tested resolutions recorded in the lockfile. Runtime installation uses peer instances supplied by Pi; coding-agent and pi-ai must be 0.99.1 or newer. Biome rejects explicit `any` in runtime source. `npm run test:coverage` requires at least 40% lines, 55% branches, and 52% functions from the focused unit fixtures. Package `prepack` runs `test:unit` plus type checking; the separate smoke is also deterministic and offline.

## Current coverage gaps

The smoke harness does not exercise every extension behavior.

There are no automated fixtures for successful management API usage parsing, cache expiry and cached failures, config schema errors, malformed corpus handling, exact threshold equality, judge retries, network timeouts, Esc cancellation, repeated or empty sentinels, router-command namespace bypass, notice text, full pi dispatch ordering, failed `setModel`, complete native thinking-picker interaction, live override availability, override-picker persistence, judge-picker persistence, masked secret input, JSON editor saving, or placeholder safety when models are absent. Provider payload fixtures stop before transport and do not cover live provider acceptance.

The offline smoke proves one integrated verdict but does not instantiate a complete Pi `AgentSession`. Changes in uncovered host-integration areas need focused manual checks or new fixtures.

## Required validation

Documentation-only changes must pass lat.md link and section validation.

Run `lat check` after editing `lat.md/`. Behavior changes should run strict type diagnostics, unit fixtures, and the offline smoke command documented in `operations.md`.
