import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const packages = [
	"proper-base",
	"proper-compact",
	"proper-flow",
	"proper-llm-router",
	"proper-model-prompts",
	"proper-pacify",
	"proper-video",
];

test("npm release config matches publishable packages", async () => {
	const config = JSON.parse(
		await readFile(new URL(".release-me.json", root), "utf8"),
	);
	assert.equal(config.type, "npm");
	assert.equal(config.branch, "main");
	assert.deepEqual(Object.keys(config.packages).sort(), packages);

	for (const name of packages) {
		const manifestPath = config.packages[name];
		assert.equal(manifestPath, `${name}/package.json`);
		const manifest = JSON.parse(
			await readFile(new URL(manifestPath, root), "utf8"),
		);
		assert.equal(manifest.name, name);
		assert.notEqual(manifest.private, true);
		assert.equal(manifest.license, "MIT");
		assert.equal(manifest.repository?.directory, name);
		assert.equal(manifest.publishConfig?.access, "public");
		assert.ok(manifest.files?.length > 0);
		assert.ok(manifest.scripts?.prepack);
	}
});

// @lat: [[lat#Package releases]]
test("extension packages ship a changelog entry for their version", async () => {
	for (const name of packages) {
		const manifest = JSON.parse(
			await readFile(new URL(`${name}/package.json`, root), "utf8"),
		);
		// Pi shows changelogs only for packages that load an extension.
		if (!manifest.pi?.extensions) continue;
		assert.ok(manifest.files.includes("CHANGELOG.md"), name);
		const changelog = await readFile(
			new URL(`${name}/CHANGELOG.md`, root),
			"utf8",
		);
		// Pi's own heading rule; an `## ` line that fails it drops its entry.
		const headings = changelog.match(/^## .*$/gm) ?? [];
		const versions = headings.map((heading) =>
			/^##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/.exec(heading)?.slice(1).map(Number),
		);
		assert.ok(versions.length > 0 && versions.every(Boolean), name);
		const released = manifest.version.split(".").map(Number);
		const newest = versions[0];
		const order =
			newest[0] - released[0] ||
			newest[1] - released[1] ||
			newest[2] - released[2];
		assert.ok(
			order >= 0,
			`${name}/CHANGELOG.md needs a "## [${manifest.version}]" entry before this version is released`,
		);
	}
});

// @lat: [[auto-update-tests#Base integration]]
test("base ships automatic updates behind its existing extension entry", async () => {
	const manifest = JSON.parse(
		await readFile(new URL("proper-base/package.json", root), "utf8"),
	);
	assert.deepEqual(manifest.pi.extensions, ["./index.ts"]);
	assert.ok(manifest.files.includes("src"));
	assert.ok(manifest.files.includes("UPDATES.md"));
	for (const file of [
		"index.ts",
		"runtime.ts",
		"readiness.ts",
		"availability.ts",
		"settings.ts",
		"inventory.mjs",
	]) {
		assert.ok(
			(
				await readFile(
					new URL(`proper-base/src/auto-update/${file}`, root),
					"utf8",
				)
			).length,
		);
	}
	await assert.rejects(readFile(new URL("proper-updater/package.json", root)), {
		code: "ENOENT",
	});
});

test("pacify ships runtime source without its test or config scaffolding", async () => {
	const manifest = JSON.parse(
		await readFile(new URL("proper-pacify/package.json", root), "utf8"),
	);
	assert.deepEqual(manifest.files, [
		"pacify.ts",
		"host.ts",
		"host-interop.ts",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
	]);
	assert.deepEqual(manifest.pi.extensions, ["./pacify.ts"]);
	assert.equal(manifest.scripts.prepack, "npm test && npm run typecheck");
});

test("video ships runtime source without its test or config scaffolding", async () => {
	const manifest = JSON.parse(
		await readFile(new URL("proper-video/package.json", root), "utf8"),
	);
	assert.deepEqual(manifest.files, [
		"video.ts",
		"media.ts",
		"payload.ts",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
	]);
	assert.deepEqual(manifest.pi.extensions, ["./video.ts"]);
	assert.equal(manifest.scripts.prepack, "npm test && npm run typecheck");
});

// @lat: [[proper-llm-router/tests#Strict validation]]
test("router release packaging stays offline and runtime-only", async () => {
	const manifest = JSON.parse(
		await readFile(new URL("proper-llm-router/package.json", root), "utf8"),
	);
	assert.equal(
		manifest.scripts.prepack,
		"npm run test:unit && npm run typecheck",
	);
	assert.deepEqual(manifest.files, [
		"llm-router.ts",
		"exemplars.jsonl",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
		"THIRD_PARTY_NOTICES.md",
	]);
});

test("npm release workflow separates verification from OIDC publishing", async () => {
	const workflow = await readFile(
		new URL(".github/workflows/publish-npm.yml", root),
		"utf8",
	);

	for (const name of packages) {
		assert.match(workflow, new RegExp(`- "${name}-v\\*"`));
	}
	assert.match(
		workflow,
		new RegExp(`\\^\\(${packages.join("\\|")}\\)-v`),
		"the tag regex must accept exactly the configured packages",
	);
	assert.match(workflow, /^permissions: \{\}$/m);
	assert.match(workflow, /^ {2}verify:\n[\s\S]*?^ {2}publish:/m);
	assert.match(workflow, /^ {2}publish:\n[\s\S]*?id-token: write/m);
	assert.doesNotMatch(
		workflow.match(/^ {2}verify:\n[\s\S]*?^ {2}publish:/m)?.[0] ?? "",
		/id-token: write/,
	);
	assert.match(workflow, /environment: npm-release/);
	assert.doesNotMatch(workflow, /registry-url:/);
	assert.match(workflow, /npm pack "\.\/\$PACKAGE_PATH"/);
	assert.match(workflow, /test -z "\$\(git status --porcelain\)"/);
	assert.match(workflow, /npm publish "\$PWD\/\$TARBALL" --access public/);
	assert.match(workflow, /gh release create "\$TAG_NAME"/);
	assert.match(workflow, /git tag -l --format='%\(contents\)'/);
	assert.match(workflow, /--notes-file "\$notes_file"/);
	assert.doesNotMatch(workflow, /--notes-from-tag/);
	assert.match(workflow, /actions\/checkout@[0-9a-f]{40} # v7\.0\.1/);
	assert.match(workflow, /actions\/setup-node@[0-9a-f]{40} # v7\.0\.0/);
	assert.match(workflow, /actions\/upload-artifact@[0-9a-f]{40} # v7\.0\.1/);
	assert.match(workflow, /actions\/download-artifact@[0-9a-f]{40} # v8\.0\.1/);
});
