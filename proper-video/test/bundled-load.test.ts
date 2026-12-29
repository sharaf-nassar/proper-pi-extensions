import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { moduleLoader } from "./module-loader.ts";

// @lat: [[proper-video/tests#Bundled loading]]
test("distributed sources load through Pi virtual package roots and register one model-only tool and its two hooks", async () => {
	const jiti = await moduleLoader();
	const directory = await mkdtemp(join(tmpdir(), "proper-video-bundled-"));
	try {
		for (const name of ["video.ts", "media.ts", "payload.ts"]) {
			await copyFile(
				new URL(`../${name}`, import.meta.url),
				join(directory, name),
			);
		}
		const extension = await jiti.import<
			(pi: Record<string, unknown>, configPath: string) => void
		>(pathToFileURL(join(directory, "video.ts")).href, {
			default: true,
		});
		const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
		const tools: Array<{
			name: string;
			exposure?: string;
			executionMode?: string;
		}> = [];
		const commands: string[] = [];
		const hostApi = {
			on: (event: string, fn: (...args: unknown[]) => void) => {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
				return () => {};
			},
			registerTool: (tool: {
				name: string;
				exposure?: string;
				executionMode?: string;
			}) => {
				tools.push(tool);
			},
			registerCommand: (name: string) => {
				commands.push(name);
			},
		};

		extension(hostApi, join(directory, "unused-config.json"));

		assert.equal(tools.length, 1);
		assert.equal(tools[0]?.name, "read_video");
		assert.equal(tools[0]?.exposure, "model-only");
		assert.deepEqual([...handlers.keys()].sort(), [
			"before_agent_start",
			"tool_call",
		]);
		assert.deepEqual(commands, []);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
