import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// @lat: [[lat.md/proper-base/tests#Verification#Clipboard backend fixture]]
test("activating proper-base does not look up Pi's retired clipboard addon", async (t) => {
	const lookups: string[] = [];
	const hook = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === "@mariozechner/clipboard") {
				lookups.push(specifier);
				throw new Error("Unexpected legacy clipboard lookup");
			}
			return nextResolve(specifier, context);
		},
	});
	t.after(() => hook.deregister());
	const { default: properBase } = await import("./base-only-fixture.ts");
	properBase({ on() {}, getCommands: () => [] } as unknown as ExtensionAPI);
	assert.deepEqual(lookups, []);
});
