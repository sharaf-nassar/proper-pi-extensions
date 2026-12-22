import assert from "node:assert/strict";
import { test } from "node:test";

import { armAvailability, loadConfig } from "../llm-router.ts";

const targets = {
	"claude-haiku-5-5": {
		provider: "cliproxyapi",
		id: "claude-haiku-5-5",
	},
	"claude-sonnet-5-5": { provider: "cliproxyapi", id: "claude-sonnet-5-5" },
	"claude-opus-5-5": { provider: "cliproxyapi", id: "claude-opus-5-5" },
	"claude-fable-5-1": { provider: "cliproxyapi", id: "claude-fable-5-1" },
	"gpt-6-luna": { provider: "cliproxyapi", id: "gpt-6-luna" },
	"gpt-6-1-sol": { provider: "cliproxyapi", id: "gpt-6.1-sol" },
	"gpt-6-astra": { provider: "cliproxyapi", id: "gpt-6-astra" },
};

// @lat: [[lat.md/proper-llm-router/tests#Verification#Usage rate-limit fixture]]
test("upstream usage 429 blocks that account's lane at the quota threshold", async () => {
	const cfg = {
		...loadConfig("/__proper-llm-router-missing-config__.json"),
		cpaBase: "http://cpa.test",
		cpaManagementKey: "test-management-key",
		quotaMaxPct: 80,
	};
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url.endsWith("/v0/management/auth-files")) {
			return Response.json({
				files: [
					{
						auth_index: "claude-account",
						provider: "claude",
						disabled: false,
						unavailable: false,
					},
				],
			});
		}
		if (url.endsWith("/v0/management/api-call")) {
			return Response.json({
				status_code: 429,
				body: {
					type: "error",
					error: { type: "rate_limit_error" },
				},
			});
		}
		throw new Error(`unexpected fetch: ${url}`);
	};

	try {
		const availability = await armAvailability(cfg, targets);
		assert.equal(availability["claude-haiku-5-5"]?.available, false);
		assert.equal(availability["claude-fable-5-1"]?.available, false);
		assert.equal(availability["gpt-6-1-sol"]?.available, true);
		const overrides = await armAvailability(cfg, {
			"gpt-6-1-sol": { provider: "cliproxyapi", id: "claude-opus-5-6" },
			"gpt-6-luna": { provider: "cliproxyapi", id: "claude-sonnet-5.6" },
			"claude-opus-5-5": { provider: "anthropic", id: "claude-opus-5-6" },
		});
		assert.equal(overrides["gpt-6-1-sol"]?.available, false);
		assert.equal(overrides["gpt-6-luna"]?.available, false);
		assert.equal(overrides["claude-opus-5-5"]?.available, true);
	} finally {
		globalThis.fetch = originalFetch;
	}
});
