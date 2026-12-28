# proper-pi-extensions — repo guide for agents

Independently installable local Pi packages: `proper-base/` (TS extension),
`proper-llm-router/` (TS routing extension + exemplar corpus),
`proper-pacify/` (TS tone-rewriting extension), `proper-video/` (TS ephemeral
native video input extension), `proper-compact/` (TS compaction
and transcript recall extension), `proper-model-prompts/` (TS per-model system
prompt extension), and `proper-flow/`
(workflow prompts + Beads formulas + implementation rail). Root is NOT an npm
package/workspace — use `npm --prefix <pkg>` or cd into each package.

## Ground rules

- Task tracking is Beads: `bd ready`, `bd show <id>`, `bd close <id>`;
  `bd prime` when stale.
- Architecture/protocol/operations per package in `lat.md/`; search before
  coding, update after changes; `lat check` runs inside both gates below.
- Pre-commit/pre-push remain the development gates. GitHub Actions runs only
  the protected npm trusted-publishing release path.

## Build, test, gates

Pi development dependencies follow `latest`; lockfiles record resolved versions.
When updating Pi, run `npm --prefix <package> update` for each TypeScript package
and rerun both gates. Do not hold development dependencies on an older Pi line.

Fresh checkout setup (repo root):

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

Gates (repo root):

```bash
pre-commit run --all-files                      # commit/fast gate
pre-commit run --hook-stage pre-push --all-files  # full gate
pre-commit run biome-fix --hook-stage manual --all-files  # apply biome fixes
```

Biome is provisioned only by pre-commit, pinned to 2.5.9 by the hook rev
and `biome.json`'s schema; no package declares it. `biome-ci` reports
format/lint errors without writing, and `biome-fix` applies them on that
same pinned binary. Never run `npx biome` — the bare `biome` name on npm
is an unrelated abandoned package that ignores the arguments and exits 0,
so it reports a false pass.

Fast = biome-ci, gitleaks, typos, markdownlint, shellcheck,
then `node scripts/check-repo.mjs fast` (node --test suites in every
package, tsc typechecks, npm pack dry-runs, exemplars JSON parse,
`lat check`). Full runs only what commit did not: `npm audit`,
`npm audit signatures`, osv-scanner, and the router smoke. Per-package
`npm run test:coverage` is available but not gated. No build step
exists anywhere.

Package releases use `.release-me.json` and package-scoped tags. Run
`./tools/release-me/release.sh bump <part> <package>` from the repo root.
The release tool does not write changelogs: before bumping an extension
package, add its notes to `<package>/CHANGELOG.md` under a `## [x.y.z]`
heading for the version being released. Pi shows those entries to users
after an update, and the commit gate rejects a release without one. The
GitHub release workflow verifies and packs without OIDC, then publishes the
exact artifact from a protected `npm-release` environment. Published packages
have their npm trusted publisher registered and a matching `<package>-v*` tag
policy on that environment. A brand-new package needs one
maintainer-authenticated first publish, then `npm trust github <package>
--file publish-npm.yml --repo sharaf-nassar/proper-pi-extensions --env
npm-release --allow-publish` (interactive 2FA) and a tag policy before the
workflow can publish it.

- Router smoke (`npm run test:smoke` in proper-llm-router/) is offline and
  credential-free; it injects the model snapshot and judge runner Pi would
  supply. Unit tests and all package typechecks are offline too.

## Gotchas

- Install into Pi with `pi install ./<package>`; stale direct-file
  registrations can double-load an extension.
- `proper-flow/install.sh link` symlinks into THIS checkout — moving the
  repo breaks `~/.beads/` links. Rail state:
  `${XDG_STATE_HOME:-~/.local/state}/bd-orchestrate`; prompt history:
  `~/.pi/agent/proper-history/`; router config:
  `${PI_CODING_AGENT_DIR:-~/.pi/agent}/llm-router.json`. For probes, isolate
  both `HOME` and `PI_CODING_AGENT_DIR` before loading any extension.
- Router self-registers `llm-router/auto` as a Pi virtual model at load
  and deletes a legacy manual chat entry for it (JSONC files are
  left alone and need a manual edit). Stray
  requests on the placeholder run on the router's `fallbackModel`.
- Toolchain: Node 22.19+, Pi 1.12.0 tested (proper-video requires
  1.9.0 for Google AI Ultra Interactions, run-trigger `messageType`, and
  model-only tool exposure; proper-llm-router requires
  1.1.0 for Claude Haiku 5.5 in the built-in catalog; proper-pacify requires 0.99.0
  for prompt preflight dispositions; proper-compact and
  proper-model-prompts require 0.87.0), TypeScript 6.
- No global installation or provider inference belongs in the proper-compact,
  proper-model-prompts, or proper-video offline test gates.
- `npm run test:subagents` in proper-model-prompts/ is an opt-in smoke run of
  the installed `pi` and pi-subagents with a fake provider; it is not gated.
