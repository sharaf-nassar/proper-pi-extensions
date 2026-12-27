import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	ModelRuntime,
	resolveModelScopeWithDiagnostics,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { followModelScope } from "../src/model-scope.ts";

const noError = (error: unknown) => assert.fail(String(error));

/** A real Pi session whose scope was resolved the way Pi's startup does it. */
async function createFixture(options: {
	catalog: string[];
	enabledModels: string[];
	cliModels?: string[];
	/** Start without a scope, as SDK hosts such as pi-subagents do. */
	unscoped?: boolean;
}) {
	const cwd = mkdtempSync(join(tmpdir(), "model-scope-"));
	const settings = SettingsManager.inMemory({
		enabledModels: options.enabledModels,
	});
	// No stored logins: the catalog is exactly the provider registered below.
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		refreshOnCreate: false,
		modelsPath: null,
	});
	const setCatalog = (ids: string[], contextWindow = 1000) => {
		runtime.unregisterProvider("cpa");
		runtime.registerProvider("cpa", {
			baseUrl: "http://127.0.0.1:1",
			apiKey: "test-key",
			api: "openai-completions",
			models: ids.map((id) => ({
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens: 100,
			})),
		});
	};
	setCatalog(options.catalog);

	let ctx: ExtensionContext | undefined;
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: settings,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			(pi) => {
				pi.on("session_start", (_event, context) => {
					ctx = context;
				});
			},
		],
	});
	await loader.reload();
	const startup = await resolveModelScopeWithDiagnostics(
		options.cliModels ?? options.enabledModels,
		runtime,
	);
	const first =
		startup.scopedModels[0]?.model ?? runtime.getAvailableSnapshot()[0];
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		...(first ? { model: first } : {}),
		...(options.unscoped ? {} : { scopedModels: startup.scopedModels }),
		modelRuntime: runtime,
		settingsManager: settings,
		sessionManager: SessionManager.inMemory(cwd),
		resourceLoader: loader,
	});
	await session.extensionRunner.emit({
		type: "session_start",
		reason: "startup",
	});
	return {
		runtime,
		session,
		settings,
		setCatalog,
		scope: () => session.scopedModels.map((entry) => entry.model.id),
		extensionScope: () => ctx?.scopedModels.map((entry) => entry.model.id),
	};
}

// @lat: [[lat.md/proper-base/tests#Verification#Model scope fixture]]
test("a followed scope tracks the catalog for the picker, cycling, and extensions", async (t) => {
	const fixture = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
	});
	const follower = followModelScope(undefined, 60_000);
	t.after(() => {
		follower.dispose();
		fixture.session.dispose();
	});
	follower.activate(fixture.session, true, noError);
	await follower.sync();
	assert.deepEqual(fixture.scope(), ["a", "b"]);

	fixture.setCatalog(["a", "c"], 2000);
	await follower.sync();

	assert.deepEqual(fixture.scope(), ["a", "c"]);
	assert.deepEqual(fixture.extensionScope(), ["a", "c"]);
	// A provider that re-registers replaces its models; the scope follows.
	assert.equal(fixture.session.scopedModels[0]?.model.contextWindow, 2000);
	assert.equal((await fixture.session.cycleModel())?.model.id, "c");

	// The same models with new data are still a change to apply.
	fixture.setCatalog(["a", "c"], 3000);
	await follower.sync();
	assert.equal(fixture.session.scopedModels[0]?.model.contextWindow, 3000);
});

test("--models patterns take precedence over enabledModels", async (t) => {
	const fixture = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
		cliModels: ["cpa/a", "cpa/c"],
	});
	const follower = followModelScope(["cpa/a", "cpa/c"], 60_000);
	t.after(() => {
		follower.dispose();
		fixture.session.dispose();
	});
	follower.activate(fixture.session, true, noError);

	fixture.setCatalog(["a", "b", "c", "d"]);
	await follower.sync();

	assert.deepEqual(fixture.scope(), ["a", "c"]);
});

test("a hand-edited scope is kept until it matches the settings again", async (t) => {
	const fixture = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
	});
	const follower = followModelScope(undefined, 60_000);
	t.after(() => {
		follower.dispose();
		fixture.session.dispose();
	});
	follower.activate(fixture.session, true, noError);
	await follower.sync();

	// `/scoped-models` narrows the session scope through the same setter.
	const b = fixture.runtime.getModel("cpa", "b");
	assert.ok(b);
	fixture.session.setScopedModels([{ model: b }]);
	fixture.setCatalog(["a", "b", "c"]);
	await follower.sync();
	assert.deepEqual(fixture.scope(), ["b"]);

	// Saving that choice makes the settings agree, so the scope is followed
	// again: it empties with the catalog and returns with it.
	fixture.settings.setEnabledModels(["cpa/b"]);
	await follower.sync();
	fixture.setCatalog(["a"]);
	await follower.sync();
	assert.deepEqual(fixture.scope(), []);
	fixture.setCatalog(["a", "b"]);
	await follower.sync();
	assert.deepEqual(fixture.scope(), ["b"]);
});

test("only a fresh session is followed when its scope already lags the catalog", async (t) => {
	const reloaded = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
	});
	const fresh = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
	});
	const followers = [
		followModelScope(undefined, 60_000),
		followModelScope(undefined, 60_000),
	] as const;
	t.after(() => {
		for (const follower of followers) follower.dispose();
		reloaded.session.dispose();
		fresh.session.dispose();
	});
	// A provider refresh lands between Pi resolving the scope and session_start.
	reloaded.setCatalog(["a", "c"]);
	fresh.setCatalog(["a", "c"]);

	followers[0].activate(reloaded.session, false, noError);
	followers[1].activate(fresh.session, true, noError);
	await Promise.all(followers.map((follower) => follower.sync()));

	// On reload the mismatch may be the user's own choice, so it stays.
	assert.deepEqual(reloaded.scope(), ["a", "b"]);
	assert.deepEqual(fresh.scope(), ["a", "c"]);
});

test("a reloaded extension keeps following and applies changed enabledModels", async (t) => {
	const fixture = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
	});
	const before = followModelScope(undefined, 60_000);
	const after = followModelScope(undefined, 60_000);
	t.after(() => {
		after.dispose();
		fixture.session.dispose();
	});
	before.activate(fixture.session, true, noError);
	await before.sync();
	before.dispose();

	fixture.settings.setEnabledModels(["cpa/a"]);
	after.activate(fixture.session, false, noError);
	await after.sync();

	assert.deepEqual(fixture.scope(), ["a"]);
});

test("catalog changes are picked up by polling until disposal", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const fixture = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
	});
	const follower = followModelScope(undefined, 250);
	t.after(() => {
		follower.dispose();
		fixture.session.dispose();
	});
	follower.activate(fixture.session, true, noError);
	await follower.sync();

	// No explicit sync from here on: only the timer can apply the change.
	fixture.setCatalog(["a"]);
	await delay(20);
	assert.deepEqual(fixture.scope(), ["a", "b"]);
	t.mock.timers.tick(250);
	await delay(20);
	assert.deepEqual(fixture.scope(), ["a"]);

	follower.dispose();
	fixture.setCatalog(["a", "b"]);
	t.mock.timers.tick(1000);
	await delay(20);
	assert.deepEqual(fixture.scope(), ["a"]);
});

test("the scope /scoped-models rewrites on open is not taken for an edit", async (t) => {
	const fixture = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*:high"],
	});
	const follower = followModelScope(undefined, 60_000);
	t.after(() => {
		follower.dispose();
		fixture.session.dispose();
	});
	follower.activate(fixture.session, true, noError);
	await follower.sync();
	assert.equal(fixture.runtime.getAvailableSnapshot().length, 2);

	// When its catalog refresh ends, Pi's selector stores the same models
	// again without their thinking levels, whether or not anything was toggled.
	fixture.session.setScopedModels(
		fixture.session.scopedModels.map(({ model }) => ({ model })),
	);
	await follower.sync();
	assert.equal(fixture.session.scopedModels[0]?.thinkingLevel, "high");

	// It stores an empty scope instead when every available model is enabled.
	fixture.session.setScopedModels([]);
	await follower.sync();
	assert.deepEqual(fixture.scope(), ["a", "b"]);

	fixture.setCatalog(["a", "b", "c"]);
	await follower.sync();
	assert.deepEqual(fixture.scope(), ["a", "b", "c"]);
});

test("an empty scope is never taken over unless it replaced a followed one", async (t) => {
	// An SDK host started this session unscoped although the settings scope it.
	const sdk = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
		unscoped: true,
	});
	// Here the user cleared a scope that covered only part of the catalog.
	const cleared = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/a"],
	});
	const followers = [
		followModelScope(undefined, 60_000),
		followModelScope(undefined, 60_000),
	] as const;
	t.after(() => {
		for (const follower of followers) follower.dispose();
		sdk.session.dispose();
		cleared.session.dispose();
	});
	followers[0].activate(sdk.session, true, noError);
	followers[1].activate(cleared.session, true, noError);
	await Promise.all(followers.map((follower) => follower.sync()));
	cleared.session.setScopedModels([]);

	sdk.setCatalog(["a", "b", "c"]);
	cleared.setCatalog(["a", "b", "c"]);
	await Promise.all(followers.map((follower) => follower.sync()));

	assert.deepEqual(sdk.scope(), []);
	assert.deepEqual(cleared.scope(), []);
});

test("an unsupported session is ignored and a failure stops following once", async () => {
	const follower = followModelScope(undefined, 60_000);
	follower.activate({ scopedModels: [] }, true, noError);
	await follower.sync();

	const errors: unknown[] = [];
	let writes = 0;
	follower.activate(
		{
			scopedModels: [],
			setScopedModels: () => writes++,
			modelRuntime: { getAvailableSnapshot: () => [] },
			settingsManager: {
				getEnabledModels() {
					throw new Error("changed host");
				},
			},
		},
		true,
		(error) => errors.push(error),
	);
	await follower.sync();
	await follower.sync();

	assert.equal(errors.length, 1);
	assert.equal(writes, 0);
});

test("a failure in a replaced session does not stop the one that replaced it", async (t) => {
	const fixture = await createFixture({
		catalog: ["a", "b"],
		enabledModels: ["cpa/*"],
	});
	const follower = followModelScope(undefined, 60_000);
	t.after(() => {
		follower.dispose();
		fixture.session.dispose();
	});
	// This catalog fails only once Pi's resolver reads it, after an await.
	const failing = new Proxy([], {
		get() {
			throw new Error("late failure");
		},
	});
	follower.activate(
		{
			scopedModels: [],
			setScopedModels() {},
			modelRuntime: { getAvailableSnapshot: () => failing },
			settingsManager: { getEnabledModels: () => ["cpa/*"] },
		},
		true,
		noError,
	);
	// Let the first session's check start, then replace it mid-flight.
	await Promise.resolve();
	follower.activate(fixture.session, true, noError);
	await follower.sync();

	fixture.setCatalog(["a"]);
	await follower.sync();
	assert.deepEqual(fixture.scope(), ["a"]);
});
