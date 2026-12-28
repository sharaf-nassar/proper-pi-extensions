import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import * as ai from "@earendil-works/pi-ai/compat";
import * as host from "@earendil-works/pi-coding-agent";
import * as typebox from "typebox";

export async function moduleLoader() {
	const require = createRequire(
		import.meta.resolve("@earendil-works/pi-coding-agent"),
	);
	const manifestPath = require.resolve("jiti/package.json");
	const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
		exports: { "./static": { import: string } };
	};
	const jitiEntry = pathToFileURL(
		join(dirname(manifestPath), manifest.exports["./static"].import),
	).href;
	const { createJiti } = (await import(jitiEntry)) as {
		createJiti: (
			id: string,
			opts: Record<string, unknown>,
		) => {
			import: <T = unknown>(
				path: string,
				opts?: { default?: boolean },
			) => Promise<T>;
		};
	};
	return createJiti(import.meta.url, {
		moduleCache: false,
		tryNative: false,
		virtualModules: {
			"@earendil-works/pi-ai": ai,
			"@earendil-works/pi-coding-agent": host,
			typebox,
		},
	});
}
