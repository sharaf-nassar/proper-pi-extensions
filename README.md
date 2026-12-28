# proper-pi-extensions

Local [Pi](https://pi.dev) packages and Beads workflow support. The repository
root is not a Pi package or npm workspace; install only the package directories
you use.

Agents configuring a complete user environment should follow
[Complete Pi setup](./PI_SETUP.md). It always installs `proper-base`, then lets
the user pick from the verified public extension set, UI/UX Pro Max, Unslop, and
Ponytail, without copying local credentials or private integrations.

## Packages and bundles

| Folder | Type | User-facing behavior |
| --- | --- | --- |
| [proper-base](./proper-base/README.md) | Pi extension | Improves transcripts, session titles, `/clear`, prompt history and search, editor keys, autocomplete, fullscreen navigation, image handling, cancellation, and footer layout. |
| [proper-llm-router](./proper-llm-router/README.md) | Pi extension | Routes each session's first task to one of eight model slots, then handles command pins, per-task overrides, quota swaps, fallbacks, and `ultra` thinking support. Requires Pi 1.1.0. |
| [proper-pacify](./proper-pacify/README.md) | Pi extension | Adds `/pacify`, `/pacify-session`, and `/pacify-config` for tone-only prompt rewriting, automatic prompt interception, and before/after session entries. Requires Pi 0.99.0. |
| [proper-video](./proper-video/README.md) | Pi extension | Adds `read_video`, guards `read` on video files, injects ephemeral inline video payloads for supported Gemini Interactions and CLIProxyAPI routes, and points Gemini served by pi-antigravity-bridge at the agent's own file tool. Requires Pi 1.9.0. |
| [proper-compact](./proper-compact/README.md) | Pi extension | Compacts from the cached conversation, keeps user messages word for word, and adds branch-scoped transcript recall. Requires Pi 0.87.0. |
| [proper-model-prompts](./proper-model-prompts/README.md) | Pi extension | Prepends or appends your own system prompt text for the models and run modes you choose, and ships built-in Claude and GPT prompts adapted from Anthropic's and OpenAI's prompting guides, in the main session and in pi-subagents children. Requires Pi 0.87.0. |
| [proper-flow](./proper-flow/README.md) | Pi prompt package | Adds `/triage`, `/file`, `/spec`, `/refine`, and `/implement-ready` for filing, planning, refining, and implementing Beads work, and ships the `constitution` and `speckit` formulas plus the worktree, retry, integration, and audit rail behind them. |

`proper-base` and `proper-llm-router` work independently. `proper-flow`
uses pi-subagents 0.91.0 or newer for parallel workflows and can use
`proper-llm-router` for per-task model selection. With both runtime extensions
installed, proper-base's `/clear` keeps the outgoing model instead of re-arming
the router. The Pi compatibility target is 1.12.0; dependency-backed
local setup requires Node 22.19 or newer.

## Install

Published packages:

```bash
pi install npm:proper-base
pi install npm:proper-llm-router
pi install npm:proper-pacify
pi install npm:proper-video
pi install npm:proper-compact
pi install npm:proper-model-prompts
pi install npm:proper-flow
```

`proper-flow` also links its Beads resources (formulas and rail) into
`~/.beads/`:

```bash
./proper-flow/install.sh link
```

Local checkout:

```bash
pi install ./proper-base
pi install ./proper-llm-router
pi install ./proper-pacify
pi install ./proper-video
pi install ./proper-compact
pi install ./proper-model-prompts
pi install ./proper-flow
```

`proper-base` includes [automatic updates](./proper-base/UPDATES.md): native
notices trigger installation on the next supported launch. Disable them with
**Automatic updates** in `/settings`. No separate updater package is needed.

Install order does not matter for `proper-pacify`; it pacifies prompts above
Pi's extension handler chain. When using both `proper-video` and
`proper-compact`, install `proper-video` before `proper-compact`.

Pi supplies the extensions' core peer packages. proper-base also depends on
`sharp` for image previews; its local checkout needs `npm install`. For the
other packages, that command only prepares the development gates below. Each package README lists its remaining setup
and runtime requirements.

## Release npm packages

`.release-me.json` opts this repository into package-aware releases. Run the
shared script from the repository root with the package name:

```bash
./tools/release-me/release.sh bump patch proper-base
./tools/release-me/release.sh bump patch proper-llm-router
./tools/release-me/release.sh bump minor proper-pacify
./tools/release-me/release.sh bump minor proper-flow
./tools/release-me/release.sh bump --dry-run patch proper-base
./tools/release-me/release.sh latest proper-flow
```

The script updates the selected package version, validates its tarball, commits
the version, creates an annotated `<package>-vX.Y.Z` tag, and atomically pushes
`main` plus the tag. The tag starts `.github/workflows/publish-npm.yml`, which
verifies and packs without OIDC permissions, publishes the exact tarball through
npm trusted publishing, then creates a GitHub Release from the tag annotation.
A brand-new package needs one maintainer-authenticated initial publish before
npm allows trusted-publisher configuration; later versions use only this flow.

All seven packages use the same trusted publisher:

- GitHub repository: `sharaf-nassar/proper-pi-extensions`
- Workflow: `publish-npm.yml`
- Environment: `npm-release`
- Allowed action: npm publish

Keep the GitHub `npm-release` environment free of required reviewers and wait
timers so releases stay automatic. Restrict its deployment policies to
`proper-base-v*`, `proper-compact-v*`, `proper-llm-router-v*`,
`proper-model-prompts-v*`, `proper-pacify-v*`, `proper-video-v*`, and `proper-flow-v*` tags. Restrict tag creation or deletion
to maintainers. Main-branch rules must allow the
release maintainer to bypass a PR-only rule for the script's atomic
version-commit plus tag push. After the first trusted release succeeds, set each
npm package to disallow token publishing.

## Repository internals

| Folder | Purpose |
| --- | --- |
| [`lat.md/`](./lat.md/) | Architecture, protocol, and verification documentation. |
| [`.beads/`](./.beads/) | Repository task state and Git hook shims. This is separate from the user-facing resources `proper-flow/install.sh` links into `~/.beads/`. |
| [`scripts/`](./scripts/) | Shared repository validation checks. |
| [`test/`](./test/) | Cross-package regression tests. |

## Validate the checkout

Initialize a fresh checkout once:

```bash
npm --prefix proper-base install
npm --prefix proper-llm-router install
npm --prefix proper-pacify install
npm --prefix proper-compact install
npm --prefix proper-model-prompts install
npm --prefix proper-video install

git config core.hooksPath .beads/hooks
pre-commit install-hooks
```

Run either gate directly:

```bash
pre-commit run --all-files
pre-commit run --hook-stage pre-push --all-files
```

The commit gate runs formatting, lint, secrets, spelling, Markdown, shell,
package tests, strict TypeScript, package checks, and lat.md validation. The
push gate runs only audits, OSV, signatures, and the offline router smoke;
it does not repeat the commit checks.

Local hooks are guardrails, not a security boundary.
