# proper-pi-extensions

proper-pi-extensions is a repository of independently installable Pi packages and workflow support bundles distributed through npm or local checkouts.

## Repository layout

Each extension owns a top-level directory containing its package manifest, runtime source, tests, README, and agent guidance. Shared repository hooks, Beads state, and lat.md documentation remain at the repository root.

The root is not an installable pi package and has no npm workspace manifest. Package-local manifests keep dependency and validation choices independent until shared tooling is actually needed.

Current packages:

- [proper-llm-router](../proper-llm-router/) — npm package `proper-llm-router`, routing each session's first task to an appropriate model.
- [proper-base](../proper-base/): npm package `proper-base`, providing baseline history, prompt editing, skill context management, cancellation, fullscreen navigation, image previews, and footer layout.
- [proper-pacify](../proper-pacify/) — npm package `proper-pacify`, rewriting prompt tone while preserving content and logging both forms.
- [proper-video](../proper-video/): npm package `proper-video`, enabling ephemeral native inline video input via `read_video` for supported Gemini Interactions and CLIProxyAPI routes, and pointing agent-bridge models at their own file tool.
- [proper-compact](../proper-compact/): npm package `proper-compact`, providing structured compaction and bounded transcript recall.
- [proper-model-prompts](../proper-model-prompts/): npm package `proper-model-prompts`, adding configured system prompt text and built-in Claude and GPT prompts for matching models and run modes in sessions and subagent children.
- [proper-flow](../proper-flow/) — npm package `proper-flow`, containing triage, bug investigation, specification, and implementation workflow prompts plus the Beads formulas and implementation rail they drive.

<!-- lat-index
- [[proper-compact]]: repository index entry
- [[proper-model-prompts]]: repository index entry
- [[proper-llm-router]] — repository index entry
- [[proper-base]] — repository index entry
- [[proper-pacify]] — repository index entry
- [[proper-video]]: repository index entry
- [[proper-flow]] — repository index entry
-->

## Installation model

Published installs use npm package names; local installs point at package directories. The repository root is not installable, and each package remains independently enabled and updated.

Every package manifest uses the `pi-package` keyword, explicit `pi.extensions` or `pi.prompts` resources, public-registry publish settings, a file allowlist, and monorepo repository metadata. A `prepack` gate validates each package before npm creates a tarball.

A package install replaces any legacy direct-file registration for the same extension. Keeping both entries can load the extension twice; keeping only the stale path can make Pi fail during startup after a move.

## Complete user setup

[PI_SETUP.md](../PI_SETUP.md) is the agent-facing runbook for reproducing the repository maintainer's public Pi environment without copying machine secrets or private integrations.

Installation is opt-in per package. `proper-base` always installs; every other extension, skill, and workflow bundle installs only after the user selects it from a single multi-select question that quotes each package's one-line purpose. `proper-flow` is offered only when the `bd` CLI is present, because all five proper-flow prompts run `bd` and the proper-flow installer hard-fails without it. Package installs remain unpinned so Pi can update them; the documented list records each source, its choice status, and what it does.

Settings changes are merge-only and limited to fullscreen TUI, skill commands, and the safe default for subagent worker context. Provider, trust, telemetry, proxy, image model, and credential choices remain user decisions.

The router registers `llm-router/auto` itself and uses Pi's authenticated chat models. CLIProxyAPI and its management quota gate are optional. The runbook backs up the active profile's settings in a fresh private directory, never writes real keys, and checks all seven npm packages against the selected set. It explicitly excludes Quill, Scribe, the superseded Ctrl+C extension, and the local lat extension fork.

Verification covers Pi package registration, Beads links, lat validation, skill discovery, router/provider health, image configuration, MCP, FFF, context view, Ponytail, and proper-flow prompt discovery, restricted to the packages the user chose. The completion report names declined packages alongside installed ones.

## Runtime responsiveness

Runtime extension entrypoints must not synchronously wait on child processes because Pi's terminal rendering and tool execution share the Node event loop.

The repository regression test discovers every `pi.extensions` manifest entry, follows its relative runtime imports, and rejects Node's synchronous child-process APIs. Install scripts, smoke commands, and repository hooks are outside that runtime graph.

## Package releases

Package releases use package-scoped tags and npm trusted publishing without stored registry tokens.

`.release-me.json` selects npm mode, requires releases from `main`, and maps `proper-base`, `proper-compact`, `proper-llm-router`, `proper-model-prompts`, `proper-pacify`, `proper-video`, and `proper-flow` to their tracked manifests. The shared `tools/release-me/release.sh` requires a configured package argument, derives the version from that manifest, and scopes release notes to the package directory. When `pi` is installed, notes generation always runs through `pi` and `--ai` selects the model (codex/auto → `gpt-5.6-sol`, claude → `claude-opus-4-7`) instead of the harness; without `pi` it falls back to the `codex` or `claude` CLIs.

`bump auto` takes no package argument: it iterates every configured package, mechanically skips packages with no commits since their last tag, and for each changed package makes one AI pass that decides the semver level and writes the release notes together. The pass receives the commit messages plus the actual diff, size-capped with lock files excluded, and is instructed to treat the diff as the source of truth so changes that commits omit or under-describe still count. Every decided release is confirmed at a prompt that accepts it, declines that package, or overrides the bump level to major, minor, or patch — manual `bump` confirmations offer the same overrides — and accepted packages release sequentially through the normal publish path, so an interrupted or partly declined run can simply be rerun. Outside npm mode the same flow releases the repository once.

Each extension package ships a `CHANGELOG.md`, listed in its `files`, that Pi reads after an update to show entries newer than the user's last seen version under Extension Updates; proper-flow loads no extension, so Pi would never show one for it. History up to November 2026 was taken from the published GitHub release notes. The release tool does not write the file, so the maintainer adds a `## [x.y.z]` entry for the version being released before bumping, and a root test fails the release commit when the newest entry is older than the manifest version or a second-level heading is not a version Pi can parse.

A package bump updates only its `package.json`, validates `npm pack`, creates a conventional release commit and annotated `<package>-vMAJOR.MINOR.PATCH` tag, then atomically pushes `main` and the tag. Dry runs change no files or refs. Retagging is disabled because npm versions are immutable.

`.github/workflows/publish-npm.yml` accepts only the seven configured package tag prefixes and then applies a strict package/version regex. Its verify job checks that the annotated tag targets a commit on the default branch, matches the config and manifest, runs package `prepack`, and uploads one integrity-described tarball without OIDC permissions.

The protected publish job downloads and verifies that exact artifact, holds only read plus `id-token: write` permissions, and publishes through npm's GitHub Actions trusted publisher. A separate `contents: write` job creates an idempotent GitHub Release from the tag annotation. Action dependencies are pinned to full commit SHAs.

All seven configured packages must trust the `publish-npm.yml` workflow in `sharaf-nassar/proper-pi-extensions` with environment `npm-release`. A brand-new package receives one maintainer-authenticated initial publish because npm cannot configure trust before the package exists, and its trusted publisher must then be registered with `npm trust github <package> --file publish-npm.yml --repo sharaf-nassar/proper-pi-extensions --env npm-release --allow-publish` before the workflow can publish it. Existing published packages have that registration; a newly added package receives it at first release. The GitHub environment has no required reviewer or wait timer, and its custom deployment policies allow a `<package>-v*` tag prefix for every current package; adding the policy for a new package is a maintainer prerequisite, not a development side effect. Repository tag rules supply the maintainer-only tag boundary; the release maintainer also needs ruleset bypass for the atomic `main` version-commit push. npm token publishing is disabled after the trusted path is proven.

## Repository validation

Shared repository hooks run pinned format, lint, secret, package, test, type, documentation, and dependency checks before changes leave a checkout.

Git uses `.beads/hooks` through `core.hooksPath`. The Beads-managed `pre-commit` and `pre-push` shims chain into `.pre-commit-config.yaml`; commit checks run deterministic local validation, while push checks skip everything the commit gate already ran and add only the offline router smoke, npm audits and signature verification, and OSV dependency scanning. Coverage-thresholded runs (`npm run test:coverage`) stay available per package but are not part of either gate.

Biome enforces formatting, recommended lint rules, JSON syntax and duplicate-key checks, explicit-any rejection in runtime source, and focused or skipped test rejection. The six TypeScript packages enable strict diagnostics, unchecked-index checks, exact optional properties, unused checks, and no-emit compilation. Markdown, shell, YAML, TOML, spelling, file hygiene, package-lock consistency, package contents, and lat.md links are also checked. The Markdown hook uses the pinned `markdownlint-cli2` npm release in pre-commit's isolated environment with the Node runtime already required on `PATH`. Explicit `language_version: system` prevents `nodeenv` from downloading a prerelease when pre-commit ignores a home-directory Node installation. Installing from the upstream checkout also installs development tools whose engine requirements exclude Node 25.

The six development lockfiles resolve Pi 1.12.0 and its transitive `brace-expansion` to 5.0.12, clearing GHSA-6j4f-fj2g-mc7p, GHSA-qhr7-859c-m2p7 and GHSA-q2hr-2g5m-vwhr. Pi 1.0.1 removed the published `npm-shrinkwrap.json` that had pinned vulnerable 5.0.9 and pins 5.0.12 as a direct dependency, so ordinary `npm --prefix <package> update` now suffices and no lockfile edits strip a `hasShrinkwrap` flag. Without the shrinkwrap, `@earendil-works/pi-ai` hoists to each package's top-level `node_modules` instead of nesting under pi-coding-agent; tests reach pi-ai internals through its public subpath exports (`@earendil-works/pi-ai/api/*`), never through nested `node_modules` paths. Pi development dependencies remain `latest`; fresh `npm ci --ignore-scripts` must resolve the patched version before both gates pass.

Pi 1.4.0 pinned vulnerable `undici` 8.10.2 and `minimatch` 10.2.6, which each development package overrode to 8.12.3 and 11.0.3. Pi 1.5.0 pins those versions itself, so those overrides are gone. Pi 1.7.0 pinned `cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m, Windows batch-file command injection) and `minimatch` 11.0.3 (GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75), which each development package overrode to 7.1.2 and 11.0.9. Pi 1.8.0 pins those versions itself, so those overrides are gone as well. Pi 1.11.0 pins `minimatch` 11.0.13, retiring the 11.0.9 override for GHSA-3924-r96c-gp9w. Pi 1.12.0 pins `semver` 7.8.6, so none of the six packages needs the override for GHSA-rfgr-cjwv-66j6 (range parsing denial of service). Declare a version-scoped override only while a published Pi requires a vulnerable dependency, and remove it once Pi catches up. npm generates the locks with scripts disabled. Development overrides never patch users' installed Pi runtime.

These local controls are friction, not a security boundary. A process with the developer's filesystem and Git permissions can replace hooks, change `core.hooksPath`, or bypass Git porcelain. Protected package-tag rules, the reviewed `npm-release` environment, and npm's exact trusted-publisher binding are the remote publication boundary.
