import assert from "node:assert/strict";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CLOUDFLARE_AI_GATEWAY_MODELS } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway.models";
import { GITHUB_COPILOT_MODELS } from "@earendil-works/pi-ai/providers/github-copilot.models";
import { OPENCODE_MODELS } from "@earendil-works/pi-ai/providers/opencode.models";
import {
	ModelRegistry,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

const originalHome = process.env.HOME;
const testHome = mkdtempSync(join(tmpdir(), "proper-llm-router-test-"));
process.env.HOME = testHome;
delete process.env.PI_CODING_AGENT_DIR; // keep models.json migration in the temp home
// Session overrides add a menu row before Judge and change startup routing.
for (const key of ["LLM_ROUTER_OFF", "LLM_ROUTER_ON"]) {
	const original = process.env[key];
	delete process.env[key];
	after(() => {
		if (original === undefined) delete process.env[key];
		else process.env[key] = original;
	});
}
const {
	default: llmRouter,
	isTrivialInput,
	loadConfig,
	maskedText,
	removeLegacyPlaceholder,
	resolveModelTarget,
	saveConfig,
} = await import("../llm-router.ts");
after(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	rmSync(testHome, { recursive: true, force: true });
});

const directModels = [
	{
		provider: "openai-codex",
		id: "gpt-6.1-sol",
		api: "openai-codex-responses",
	},
	{
		provider: "anthropic",
		id: "claude-haiku-5-5",
		api: "anthropic-messages",
	},
	{
		provider: "anthropic",
		id: "claude-sonnet-5-5",
		api: "anthropic-messages",
	},
	{
		provider: "anthropic",
		id: "claude-opus-5-5",
		api: "anthropic-messages",
	},
	{
		provider: "anthropic",
		id: "claude-fable-5-1",
		api: "anthropic-messages",
	},
];

// @lat: [[lat.md/proper-llm-router/tests#Verification#Non-CPA routing fixture]]
test("model targets resolve across configured Pi providers", () => {
	assert.equal(resolveModelTarget("", directModels), undefined);
	assert.equal(
		resolveModelTarget("openai/gpt-6.1-sol", directModels),
		undefined,
	);
	assert.deepEqual(
		resolveModelTarget("claude-opus-5-5", directModels),
		directModels[3],
	);
	assert.deepEqual(
		resolveModelTarget("anthropic/claude-opus-5-5", directModels),
		directModels[3],
	);
	// Copilot spells Claude versions with dots
	const copilotOpus = {
		provider: "github-copilot",
		id: "claude-opus-5.5",
		api: "anthropic-messages",
	};
	assert.deepEqual(
		resolveModelTarget("claude-opus-5-5", [copilotOpus]),
		copilotOpus,
	);

	const withCpa = [
		...directModels,
		{
			provider: "cliproxyapi",
			id: "claude-opus-5-5",
			api: "openai-responses",
		},
		{
			provider: "cliproxyapi",
			id: "claude-haiku-4-5-20251001",
			api: "openai-responses",
		},
	];
	assert.equal(
		resolveModelTarget("claude-opus-5-5", withCpa)?.provider,
		"cliproxyapi",
	);
	assert.equal(
		resolveModelTarget("claude-haiku-4-5", withCpa)?.provider,
		"cliproxyapi",
	);
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Non-CPA routing fixture]]
test("resolveModelTarget keeps Claude 5.6 catalog pins on their providers", () => {
	for (const family of ["opus", "sonnet"] as const) {
		const dashed = `claude-${family}-5-6` as const;
		const dotted = `claude-${family}-5.6` as const;
		const opencode = OPENCODE_MODELS[dashed];
		const copilot = GITHUB_COPILOT_MODELS[dotted];
		const cloudflare = CLOUDFLARE_AI_GATEWAY_MODELS[dashed];
		const catalog = [opencode, copilot, cloudflare];

		for (const model of catalog) {
			const pin = `${model.provider}/${model.id}`;
			assert.equal(resolveModelTarget(pin, catalog), model, pin);
		}
		assert.equal(resolveModelTarget(dashed, catalog), copilot);
		assert.equal(resolveModelTarget(dotted, catalog), copilot);
		assert.equal(
			resolveModelTarget(dashed, [opencode, cloudflare]),
			cloudflare,
		);
	}
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Non-CPA routing fixture]]
test("virtual placeholder dispatches stray requests to the fallback", () => {
	const registered: any[] = [];
	llmRouter({
		on() {},
		registerVirtualModel(model: unknown) {
			registered.push(model);
		},
		registerCommand() {},
	} as unknown as Parameters<typeof llmRouter>[0]);
	assert.equal(registered.length, 1);
	const [auto] = registered;
	assert.equal(`${auto.provider}/${auto.id}`, "llm-router/auto");
	const ctx = (models: typeof directModels) => ({
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) =>
				models.find((m) => m.provider === provider && m.id === id),
		},
	});
	const request = { thinkingLevel: "high", reason: "user" };
	const route = auto.route(request, ctx(directModels));
	assert.equal(
		`${route.model.provider}/${route.model.id}`,
		"openai-codex/gpt-6.1-sol",
	);
	assert.equal(route.thinkingLevel, "high");
	assert.throws(() => auto.route(request, ctx([])), /fallback gpt-6\.1-sol/);
});

test("profile selection after import isolates router reads and writes", () => {
	const home = join(testHome, ".pi", "agent");
	const profile = join(testHome, "alternate profile");
	mkdirSync(home, { recursive: true });
	mkdirSync(profile);
	const original = join(home, "llm-router.json");
	writeFileSync(original, '{"fallbackModel":"home"}');
	try {
		process.env.PI_CODING_AGENT_DIR = profile;
		assert.notEqual(loadConfig().fallbackModel, "home");
		saveConfig({ ...loadConfig(), fallbackModel: "alternate" });
		assert.equal(loadConfig().fallbackModel, "alternate");
		assert.equal(loadConfig(original).fallbackModel, "home");
		if (process.platform !== "win32") {
			assert.equal(statSync(join(profile, "llm-router.json")).mode & 0o077, 0);
		}
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(original);
	}
});

test("profile writes never replace a dangling settings symlink", (t) => {
	if (process.platform === "win32") return;
	const profile = join(testHome, "linked");
	mkdirSync(profile);
	process.env.PI_CODING_AGENT_DIR = profile;
	t.after(() => {
		delete process.env.PI_CODING_AGENT_DIR;
	});
	const file = join(profile, "llm-router.json");
	const target = join(profile, "external.json");
	symlinkSync(target, file);
	assert.throws(() => saveConfig(loadConfig()), { code: "ENOENT" });
	assert.ok(lstatSync(file).isSymbolicLink());
	writeFileSync(target, "{}");
	saveConfig({ ...loadConfig(), enabled: false });
	assert.ok(lstatSync(file).isSymbolicLink());
	assert.equal(loadConfig(target).enabled, false);
});

test("migration preserves non-chat auto models and their provider settings", () => {
	const file = join(testHome, "typed-models.json");
	const models = [
		{
			type: "classifier",
			id: "auto",
			api: "typesafe-system-one",
			contextWindow: 32768,
		},
		{ type: "image", id: "auto", api: "openrouter-images" },
		{ id: "other" },
	];
	const provider = { baseUrl: "https://example.invalid", models };
	const original = { providers: { "llm-router": provider } };
	writeFileSync(file, JSON.stringify(original));
	assert.equal(removeLegacyPlaceholder(file), false);
	assert.equal(readFileSync(file, "utf8"), JSON.stringify(original));
	for (const legacy of [{ id: "auto" }, { id: "auto", type: "chat" }]) {
		writeFileSync(
			file,
			JSON.stringify({
				providers: {
					"llm-router": { ...provider, models: [legacy, ...models] },
				},
			}),
		);
		assert.equal(removeLegacyPlaceholder(file), true);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), original);
	}
	const settings = { classifierModelOverrides: { auto: { name: "decision" } } };
	writeFileSync(
		file,
		JSON.stringify({
			providers: { "llm-router": { ...settings, models: [{ id: "auto" }] } },
		}),
	);
	assert.equal(removeLegacyPlaceholder(file), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		providers: { "llm-router": settings },
	});
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Legacy placeholder migration]]
test("legacy models.json placeholder is removed before registration", async () => {
	const agentDir = join(testHome, ".pi", "agent");
	const file = join(agentDir, "models.json");
	mkdirSync(agentDir, { recursive: true });
	assert.equal(removeLegacyPlaceholder(file), false); // missing file
	writeFileSync(file, '{ // comment\n "providers": {} }');
	assert.equal(removeLegacyPlaceholder(file), false); // JSONC left alone
	writeFileSync(
		file,
		JSON.stringify({
			providers: {
				"llm-router": {
					baseUrl: "http://127.0.0.1:1/v1",
					models: [{ id: "auto" }],
				},
				other: { models: [{ id: "x" }] },
			},
		}),
	);

	const registered: unknown[] = [];
	const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
	const switched: unknown[] = [];
	llmRouter({
		on(name: string, handler: (event: any, ctx: any) => Promise<void>) {
			handlers.set(name, handler);
		},
		registerVirtualModel(model: unknown) {
			registered.push(model);
		},
		registerCommand() {},
		async setModel(model: unknown) {
			switched.push(model);
			return true;
		},
	} as unknown as Parameters<typeof llmRouter>[0]);
	// Pi still holds the physical entry until the registry reloads.
	assert.equal(registered.length, 0);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		providers: { other: { models: [{ id: "x" }] } },
	});

	const virtual = { provider: "llm-router", id: "auto", api: "pi-virtual" };
	const refreshes: unknown[] = [];
	const notices: string[] = [];
	await handlers.get("session_start")?.(
		{ reason: "resume" },
		{
			model: { provider: "llm-router", id: "auto", api: "openai-completions" },
			modelRegistry: {
				refresh: async (options: unknown) => refreshes.push(options),
				find: () => virtual,
			},
			sessionManager: { getBranch: () => [] },
			ui: { notify: (message: string) => notices.push(message) },
		},
	);
	assert.deepEqual(refreshes, [
		{ providers: ["llm-router"], allowNetwork: false },
	]);
	assert.equal(registered.length, 1);
	assert.deepEqual(switched, [virtual]);
	assert.match(
		notices[0] ?? "",
		/removed the obsolete llm-router\/auto chat model/,
	);
	rmSync(file);
});

test("Pi keeps typed models and reports an unauthenticated shared provider after migration", async (t) => {
	const profile = join(testHome, "mixed");
	mkdirSync(profile);
	process.env.PI_CODING_AGENT_DIR = profile;
	t.after(() => {
		delete process.env.PI_CODING_AGENT_DIR;
	});
	const modelsPath = join(profile, "models.json");
	for (const authenticated of [false, true]) {
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"llm-router": {
						baseUrl: "https://example.invalid/v1",
						api: "openai-completions",
						...(authenticated ? { apiKey: "offline" } : {}),
						models: [
							{ id: "auto" },
							{
								type: "classifier",
								id: "auto",
								api: "typesafe-system-one",
								contextWindow: 32768,
							},
						],
					},
				},
			}),
		);
		const runtime = await ModelRuntime.create({
			refreshOnCreate: false,
			modelsPath,
		});
		try {
			const registry = new ModelRegistry(runtime);
			const old = registry.find("llm-router", "auto");
			assert.equal(old?.api, "openai-completions");
			let start: any;
			let selected: string | undefined;
			const errors: string[] = [];
			llmRouter({
				on(name: string, handler: any) {
					if (name === "session_start") start = handler;
				},
				registerCommand() {},
				registerVirtualModel(def: any) {
					runtime.registerVirtualModel(def);
				},
				async setModel(model: any) {
					if (!registry.hasConfiguredAuth(model)) return false;
					selected = model.api;
					return true;
				},
			} as unknown as Parameters<typeof llmRouter>[0]);
			await start(
				{ reason: "resume" },
				{
					model: old,
					modelRegistry: registry,
					sessionManager: { getBranch: () => [] },
					ui: {
						notify(text: string, level: string) {
							if (level === "error") errors.push(text);
						},
					},
				},
			);
			assert.equal(
				registry.findOfType("classifier", "llm-router", "auto")?.api,
				"typesafe-system-one",
			);
			assert.equal(selected, authenticated ? "pi-virtual" : undefined);
			if (authenticated) assert.deepEqual(errors, []);
			else assert.match(errors.join(""), /llm-router\/auto.*auth/i);
		} finally {
			await runtime.dispose();
		}
	}
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Non-CPA routing fixture]]
test("first input routes through Pi providers without CPA", async () => {
	let inputHandler:
		| ((event: any, ctx: any) => Promise<{ action: string }>)
		| undefined;
	let switched: any;
	let completed = 0;
	const notices: string[] = [];
	const pi = {
		on(name: string, handler: typeof inputHandler) {
			if (name === "input") inputHandler = handler;
		},
		registerVirtualModel() {},
		registerCommand() {},
		async setModel(model: unknown) {
			switched = model;
			return true;
		},
	};
	llmRouter(pi as unknown as Parameters<typeof llmRouter>[0]);
	assert.ok(inputHandler);

	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		throw new Error(`unexpected network request: ${input}`);
	};
	try {
		const models = directModels.map((model) => ({ ...model }));
		const ctx = {
			model: { provider: "llm-router", id: "auto" },
			modelRegistry: {
				getAvailable: () => models,
				find: (provider: string, id: string) =>
					models.find(
						(model) => model.provider === provider && model.id === id,
					),
				async complete() {
					completed += 1;
					return {
						content: [
							{
								type: "toolCall",
								name: "route_model",
								arguments: {
									model: "claude-opus-5-5",
									rationale: "localized repository fix",
								},
							},
						],
					};
				},
			},
			ui: {
				notify(message: string) {
					notices.push(message);
				},
				onTerminalInput: undefined,
			},
		};
		const input = { text: "fix typo in README.md", images: [] };
		await inputHandler(input, {
			...ctx,
			model: { provider: "llm-router", id: "other" },
		});
		assert.equal(completed, 0);
		await inputHandler(input, ctx);
		assert.equal(completed, 1);
		assert.equal(switched?.provider, "anthropic", notices.join("\n"));
		assert.equal(switched?.id, "claude-opus-5-5");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Trivial input fixture]]
test("trivial and image-only first inputs use the fallback without a judge call", async () => {
	for (const text of [
		"y",
		"A",
		"1B",
		"yes.",
		"lg",
		"continue",
		"1A 2B 3C",
		"A and B",
		"go ahead",
		"https://example.com/a/b",
		"/skill:review",
	]) {
		assert.equal(isTrivialInput(text), true, text);
	}
	for (const text of [
		"fix the parser",
		"fix typo in README.md",
		"/skill:review the parser",
	]) {
		assert.equal(isTrivialInput(text), false, text);
	}

	let inputHandler:
		| ((event: any, ctx: any) => Promise<{ action: string; text?: string }>)
		| undefined;
	let switched: any;
	llmRouter({
		on(name: string, handler: typeof inputHandler) {
			if (name === "input") inputHandler = handler;
		},
		registerVirtualModel() {},
		registerCommand() {},
		async setModel(model: unknown) {
			switched = model;
			return true;
		},
	} as unknown as Parameters<typeof llmRouter>[0]);
	assert.ok(inputHandler);

	const models = directModels.map((model) => ({ ...model }));
	const ctx = {
		model: { provider: "llm-router", id: "auto" },
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) =>
				models.find((model) => model.provider === provider && model.id === id),
			async complete() {
				throw new Error("trivial input must never reach the judge");
			},
		},
		ui: { notify() {}, onTerminalInput: undefined },
	};
	assert.deepEqual(await inputHandler({ text: "1A 2B", images: [] }, ctx), {
		action: "continue",
	});
	assert.equal(switched?.id, "gpt-6.1-sol");

	// an unknown sentinel on a trivial reply is still stripped
	switched = undefined;
	assert.deepEqual(
		await inputHandler({ text: "[[llm-router: nope]] y", images: [] }, ctx),
		{ action: "transform", text: "y", images: [] },
	);
	assert.equal(switched?.id, "gpt-6.1-sol");

	const images = [
		{ type: "image", mimeType: "image/png", data: "fixture-image" },
	];
	for (const source of ["interactive", "rpc", "extension"]) {
		for (const text of ["", " \n\t"]) {
			switched = undefined;
			const event = { text, images, source };
			const original = structuredClone(event);
			assert.deepEqual(await inputHandler(event, ctx), { action: "continue" });
			assert.equal(switched?.id, "gpt-6.1-sol");
			assert.deepEqual(event, original);
			assert.equal(event.images, images);
		}
	}
	for (const images of [undefined, []]) {
		switched = undefined;
		assert.deepEqual(await inputHandler({ text: " \n", images }, ctx), {
			action: "continue",
		});
		assert.equal(switched, undefined);
	}
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Non-CPA routing fixture]]
test("pinned commands switch direct providers without CPA", async () => {
	let inputHandler:
		| ((event: any, ctx: any) => Promise<{ action: string }>)
		| undefined;
	let switched: any;
	llmRouter({
		on(name: string, handler: typeof inputHandler) {
			if (name === "input") inputHandler = handler;
		},
		registerVirtualModel() {},
		registerCommand() {},
		async setModel(model: unknown) {
			switched = model;
			return true;
		},
	} as unknown as Parameters<typeof llmRouter>[0]);
	assert.ok(inputHandler);

	const models = directModels.map((model) => ({ ...model }));
	await inputHandler(
		{ text: "/file diagnose the parser", images: [] },
		{
			model: { provider: "llm-router", id: "auto" },
			modelRegistry: {
				getAvailable: () => models,
				find: (provider: string, id: string) =>
					models.find(
						(model) => model.provider === provider && model.id === id,
					),
			},
			ui: { notify() {} },
		},
	);
	assert.equal(switched?.provider, "anthropic");
	assert.equal(switched?.id, "claude-fable-5-1");
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Masked prompt fixture]]
test("masked prompt keeps shifted keys and drops other escape sequences", () => {
	assert.equal(maskedText("a"), "a");
	assert.equal(maskedText("\x1b[27;2;71~"), "G");
	assert.equal(maskedText("\x1b[97:65;2u"), "A");
	assert.equal(maskedText("\x1b[200~sk-\x07Key\x1b[201~"), "sk-Key");
	assert.equal(maskedText("\x1b[A"), "");
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Non-CPA config fixture]]
test("config UI preselects values and wraps backward", async () => {
	let configHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
	llmRouter({
		on() {},
		registerVirtualModel() {},
		registerCommand(name: string, command: { handler: typeof configHandler }) {
			if (name === "llm-router-config") configHandler = command.handler;
		},
	} as unknown as Parameters<typeof llmRouter>[0]);
	assert.ok(configHandler);

	let wrapped: string | undefined;
	await configHandler("", {
		hasUI: true,
		mode: "tui",
		modelRegistry: { getAvailable: () => directModels },
		ui: {
			notify() {},
			select: async () => {
				throw new Error("config picker should use custom UI in TUI mode");
			},
			custom: async (factory: any) => {
				const component = factory(
					{ requestRender() {} },
					{
						fg: (_color: string, text: string) => text,
						bold: (text: string) => text,
					},
					{},
					(value: string | undefined) => {
						wrapped = value;
					},
				);
				component.handleInput("\x1b[A");
				component.handleInput("\r");
				return wrapped;
			},
		},
	});
	assert.equal(wrapped, "Done");

	mkdirSync(join(testHome, ".pi", "agent"), { recursive: true });
	const picks: string[] = [];
	let menu = 0;
	// main menu opens on the routing switch; Judge is the second entry
	const inputs = [
		["\x1b[B", "\r"],
		["\r"],
		["\r"],
		["\x1b[B", "\r"],
		["\x1b[B", "\x1b[B", "\r"],
		["\r"],
		["\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\r"],
	];
	await configHandler("", {
		hasUI: true,
		mode: "tui",
		modelRegistry: { getAvailable: () => directModels },
		ui: {
			notify() {},
			select: async () => {
				throw new Error("config picker should use custom UI in TUI mode");
			},
			custom: async (factory: any) => {
				let selected: string | undefined;
				const component = factory(
					{ requestRender() {} },
					{
						fg: (_color: string, text: string) => text,
						bold: (text: string) => text,
					},
					{},
					(value: string | undefined) => {
						selected = value;
					},
				);
				for (const input of inputs[menu++] ?? []) component.handleInput(input);
				if (selected) picks.push(selected);
				return selected;
			},
		},
	});
	assert.deepEqual(picks.slice(0, 2), ["Judge", "Model"]);
	assert.equal(picks[2]?.startsWith("openai-codex/gpt-6.1-sol"), true);
	assert.deepEqual(picks.slice(3, 5), ["Judge", "Fast"]);
	assert.equal(picks[5]?.startsWith("off"), true);
	assert.equal(picks[6], "Done");
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Non-CPA config fixture]]
test("config UI hides CPA-only controls and JSON fields without CPA", async () => {
	let configHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
	llmRouter({
		on() {},
		registerVirtualModel() {},
		registerCommand(name: string, command: { handler: typeof configHandler }) {
			if (name === "llm-router-config") configHandler = command.handler;
		},
	} as unknown as Parameters<typeof llmRouter>[0]);
	assert.ok(configHandler);

	const menus: string[][] = [];
	const replies: Array<string | undefined> = [
		"Edit full config (JSON)",
		"Done",
	];
	let edited = "";
	await configHandler("", {
		hasUI: true,
		modelRegistry: { getAvailable: () => directModels },
		ui: {
			notify() {},
			select: async (_title: string, items: string[]) => {
				menus.push(items);
				return replies.shift();
			},
			editor: async (_title: string, value: string) => {
				edited = value;
				return undefined;
			},
		},
	});

	assert.equal((menus[0] ?? []).includes("Quota threshold"), false);
	assert.equal((menus[0] ?? []).includes("CPA management key"), false);
	const visible = JSON.parse(edited);
	for (const key of [
		"cpaBase",
		"quotaMaxPct",
		"cpaManagementKey",
		"cpaManagementKeyEnv",
	]) {
		assert.equal(key in visible, false, key);
	}

	const previous = loadConfig();
	try {
		saveConfig({ ...previous, cpaManagementKey: "offline-marker" });
		replies.push("Edit full config (JSON)", "Done");
		await configHandler("", {
			hasUI: true,
			modelRegistry: {
				getAvailable: () => [{ provider: "cliproxyapi", id: "model" }],
			},
			ui: {
				notify() {},
				select: async () => replies.shift(),
				editor: async (_title: string, value: string) => {
					assert.doesNotMatch(value, /offline-marker/);
					return JSON.stringify({
						...JSON.parse(value),
						fallbackModel: "updated",
					});
				},
			},
		});
		assert.equal(loadConfig().fallbackModel, "updated");
		assert.equal(loadConfig().cpaManagementKey, "offline-marker");
	} finally {
		saveConfig(previous);
	}
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Startup and resume fixture]]
test("startup preserves persisted conversations but arms new and stale sessions", async () => {
	let sessionStart:
		| ((event: { reason: string }, ctx: any) => Promise<void>)
		| undefined;
	const switches: string[] = [];
	llmRouter({
		on(name: string, handler: typeof sessionStart) {
			if (name === "session_start") sessionStart = handler;
		},
		registerVirtualModel() {},
		registerCommand() {},
		async setModel(model: { provider: string; id: string }) {
			switches.push(`${model.provider}/${model.id}`);
			return true;
		},
	} as unknown as Parameters<typeof llmRouter>[0]);
	assert.ok(sessionStart);

	const sessionDir = join(testHome, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	const prior = SessionManager.create(testHome, sessionDir);
	prior.appendMessage({
		role: "user",
		content: "already routed",
		timestamp: 1,
	});
	prior.appendMessage({
		role: "assistant",
		content: [],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.6-terra",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	});
	const priorFile = prior.getSessionFile();
	assert.ok(priorFile);
	const restored = SessionManager.open(priorFile);
	const auto = { provider: "llm-router", id: "auto" };
	const terra = { provider: "openai-codex", id: "gpt-5.6-terra" };
	const ctxFor = (sessionManager: SessionManager) => ({
		model: terra,
		sessionManager,
		modelRegistry: {
			find: (provider: string, id: string) =>
				[auto, terra].find(
					(model) => model.provider === provider && model.id === id,
				),
		},
	});

	// Pi CLI -c/--session starts the loaded session with reason "startup".
	await sessionStart({ reason: "startup" }, ctxFor(restored));
	assert.deepEqual(switches, []);

	const fresh = SessionManager.create(testHome, sessionDir);
	await sessionStart({ reason: "startup" }, ctxFor(fresh));
	assert.deepEqual(switches, ["llm-router/auto"]);

	// A persisted model change without conversation content is still a fresh
	// session; stale router state must not suppress automatic arming.
	const stale = SessionManager.create(testHome, sessionDir);
	stale.appendModelChange("openai-codex", "gpt-5.6-terra");
	stale.appendMessage({
		role: "system",
		content: "session setup only",
		timestamp: 0,
	});
	await sessionStart({ reason: "startup" }, ctxFor(stale));
	assert.deepEqual(switches, ["llm-router/auto", "llm-router/auto"]);
});

// @lat: [[lat.md/proper-llm-router/tests#Verification#Routing switch fixture]]
test("routing switch disables globally and re-enables per session", async () => {
	let configHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
	let sessionStart:
		| ((event: { reason: string }, ctx: any) => Promise<void>)
		| undefined;
	let agentStart:
		| ((event: {
				systemPromptOptions: {
					sections: Record<string, string>;
					forceSystemPrompt?: string;
				};
		  }) => unknown)
		| undefined;
	const switches: string[] = [];
	llmRouter({
		on(name: string, handler: any) {
			if (name === "session_start") sessionStart = handler;
			if (name === "before_agent_start") agentStart = handler;
		},
		registerVirtualModel() {},
		registerCommand(name: string, command: { handler: typeof configHandler }) {
			if (name === "llm-router-config") configHandler = command.handler;
		},
		async setModel(model: { provider: string; id: string }) {
			switches.push(`${model.provider}/${model.id}`);
			return true;
		},
	} as unknown as Parameters<typeof llmRouter>[0]);
	assert.ok(configHandler);
	assert.ok(sessionStart);
	assert.ok(agentStart);

	mkdirSync(join(testHome, ".pi", "agent"), { recursive: true });
	const configPath = join(testHome, ".pi", "agent", "llm-router.json");
	const auto = { provider: "llm-router", id: "auto" };
	const terra = { provider: "openai-codex", id: "gpt-5.6-terra" };
	const models = [auto, ...directModels];
	const menus: string[][] = [];
	const ctxFor = (
		current: { provider: string; id: string },
		replies: string[],
	) => ({
		hasUI: true,
		model: current,
		sessionManager: { getBranch: () => [] },
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) =>
				models.find((model) => model.provider === provider && model.id === id),
		},
		ui: {
			notify() {},
			select: async (_title: string, items: string[]) => {
				menus.push(items);
				return replies.shift();
			},
		},
	});
	const subagentChild = process.env.PI_SUBAGENT_CHILD;
	const fanoutChild = process.env.PI_SUBAGENT_FANOUT_CHILD;
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_SUBAGENT_FANOUT_CHILD;
	try {
		// off globally: armed session moves to the fallback, startup no longer
		// forces auto, sentinel help disappears
		await configHandler(
			"",
			ctxFor(auto, ["Disable routing (all sessions)", "Done"]),
		);
		assert.equal(menus[0]?.[0], "Disable routing (all sessions)");
		assert.equal(menus[0]?.includes("Enable routing for this session"), false);
		assert.equal(loadConfig(configPath).enabled, false);
		assert.deepEqual(switches, ["openai-codex/gpt-6.1-sol"]);
		assert.deepEqual(menus[1]?.slice(0, 2), [
			"Enable routing (all sessions)",
			"Enable routing for this session",
		]);
		await sessionStart({ reason: "startup" }, ctxFor(terra, []));
		assert.equal(switches.length, 1);
		const disabledPrompt = { systemPromptOptions: { sections: {} } };
		assert.equal(agentStart(disabledPrompt), undefined);
		assert.deepEqual(disabledPrompt.systemPromptOptions.sections, {});

		// on for this session only: env override, session re-armed, file
		// still off, children spawned from this process inherit the override
		await configHandler(
			"",
			ctxFor(terra, ["Enable routing for this session", "Done"]),
		);
		assert.equal(process.env.LLM_ROUTER_ON, "1");
		assert.equal(loadConfig(configPath).enabled, false);
		assert.equal(switches.at(-1), "llm-router/auto");
		assert.equal(menus.at(-1)?.[1], "Disable routing for this session");
		await sessionStart({ reason: "startup" }, ctxFor(terra, []));
		assert.equal(switches.length, 3);
		const enabledPrompt: Parameters<NonNullable<typeof agentStart>>[0] = {
			systemPromptOptions: { sections: {} },
		};
		assert.equal(agentStart(enabledPrompt), undefined);
		assert.match(
			enabledPrompt.systemPromptOptions.sections.proper_llm_router ?? "",
			/task-text|prefix that task string/,
		);
		assert.equal(
			enabledPrompt.systemPromptOptions.forceSystemPrompt,
			undefined,
		);
		const forced = {
			systemPromptOptions: {
				sections: {},
				forceSystemPrompt: "Explicit replacement",
			},
		};
		agentStart(forced);
		assert.match(
			forced.systemPromptOptions.forceSystemPrompt,
			/^Explicit replacement\n\n/,
		);

		// session override off again, then back on globally
		await configHandler(
			"",
			ctxFor(auto, [
				"Disable routing for this session",
				"Enable routing (all sessions)",
				"Done",
			]),
		);
		assert.equal(process.env.LLM_ROUTER_ON, undefined);
		assert.equal(loadConfig(configPath).enabled, true);
		assert.deepEqual(switches.slice(3), [
			"openai-codex/gpt-6.1-sol",
			"llm-router/auto",
		]);
		assert.equal(
			menus.at(-1)?.includes("Enable routing for this session"),
			false,
		);
	} finally {
		delete process.env.LLM_ROUTER_ON;
		if (subagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = subagentChild;
		if (fanoutChild === undefined) delete process.env.PI_SUBAGENT_FANOUT_CHILD;
		else process.env.PI_SUBAGENT_FANOUT_CHILD = fanoutChild;
		saveConfig({ ...loadConfig(configPath), enabled: true });
	}
});
