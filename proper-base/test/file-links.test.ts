import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	initTheme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	getCapabilities,
	getOsc8LinkAtColumn,
	Spacer,
	setCapabilities,
	stripTerminalSequences,
	type Terminal,
	TuiAltScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { createPathLinker } from "../src/file-links.ts";
import { installOsc8LinkIds } from "../src/osc8-link-ids.ts";
import { installTranscriptCleanup } from "../src/transcript-cleanup.ts";

function fixture(t: TestContext, filename: string) {
	initTheme("dark", false);
	const caps = getCapabilities();
	setCapabilities({ ...caps, hyperlinks: true });
	t.after(() => setCapabilities(caps));
	const cwd = mkdtempSync(join(tmpdir(), "file-links-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const path = join(cwd, filename);
	writeFileSync(path, "");
	const chat = new Container();
	const document = new Container();
	document.addChild(new Container());
	document.addChild(new Container());
	document.addChild(chat);
	let idle = false;
	const controller = installTranscriptCleanup(
		{
			children: [document],
			requestRender() {},
			addInputListener: () => () => {},
		} as never,
		{ cwd, isIdle: () => idle, ui: { getToolsExpanded: () => false } } as never,
	);
	assert.ok(controller);
	t.after(() => controller.uninstall());
	const theme = { ...getMarkdownTheme(), showLinkUrls: true };
	const assistant = new AssistantMessageComponent(undefined, false, theme);
	chat.addChild(assistant);
	return {
		cwd,
		path,
		chat,
		assistant,
		theme,
		controller,
		settle() {
			idle = true;
			controller.settle();
		},
	};
}

function message(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-responses",
		provider: "openai",
		model: "test",
		content,
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function links(row: string) {
	const fragments: { target: string; text: string }[] = [];
	let active: (typeof fragments)[number] | undefined;
	let column = 0;
	for (const char of stripTerminalSequences(row)) {
		const target = getOsc8LinkAtColumn(row, column);
		column += visibleWidth(char);
		if (!target) active = undefined;
		else if (target === active?.target) active.text += char;
		else {
			active = { target, text: char };
			fragments.push(active);
		}
	}
	return fragments;
}

// @lat: [[lat.md/proper-base/tests#Verification#Hyperlink identity fixture]]
for (const inline of [false, true]) {
	test(`wrapped ${inline ? "inline-code" : "plain"} table path during streaming, completion and resize`, (t) => {
		const f = fixture(
			t,
			"a-long-absolute-path-that-must-span-several-wrapped-table-rows.png",
		);
		const label = inline ? `\`${f.path}\`` : f.path;
		const table = `| Path | Description |\n|---|---|\n| ${label} | Neighboring words must stay outside the link |`;
		const reply = message([{ type: "text", text: table }]);
		const native = new AssistantMessageComponent(reply, false, f.theme);
		const check = (width: number) => {
			const rows = f.chat.render(width);
			assert.deepEqual(
				rows.map(stripTerminalSequences),
				native.render(width).map(stripTerminalSequences),
			);
			const linkedRows = rows.map(links).filter((row) => row.length);
			assert.ok(
				linkedRows.length >= 3,
				`expected three or more linked table rows at width ${width}`,
			);
			const ids = rows.flatMap((row) =>
				[...row.matchAll(/\]8;id=(proper-file-\w+);/gu)].map(
					(match) => match[1],
				),
			);
			assert.equal(ids.length, linkedRows.length);
			assert.equal(new Set(ids).size, 1);
			const fragments = linkedRows.flat();
			assert.deepEqual(
				new Set(fragments.map(({ target }) => target)),
				new Set([pathToFileURL(f.path).href]),
			);
			assert.equal(fragments.map(({ text }) => text).join(""), f.path);
		};
		f.assistant.updateContent(reply, true);
		check(40);
		f.assistant.updateContent(reply, false);
		f.controller.completeAssistant(reply);
		check(40);
		f.settle();
		check(52);
	});
}

test("a streamed list path opens from both rows on its first full frame before scrolling", (t) => {
	const f = fixture(
		t,
		"follow-those-tails-single-shot-blockout-puddle-rich-layout.mp4",
	);
	const uri = pathToFileURL(f.path).href;
	const opened: string[] = [];
	let output = "";
	const first = f.path.slice(0, f.path.indexOf("e-rich-layout.mp4"));
	const terminal = {
		columns: visibleWidth(first) + 4,
		rows: 9,
		write(data: string) {
			output += data;
		},
	} as unknown as Terminal;
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		openUrl: (url) => opened.push(url),
	});
	const screen = tui as any;
	// Drive Pi's differential renderer without starting a real terminal or timers.
	screen.stopped = false;
	screen.altScreenActive = true;
	tui.requestRender = () => {
		screen.contentChanged = true;
	};
	screen.requestViewRender = () => {};
	tui.addChild(new Spacer(15));
	tui.addChild(f.chat);
	const dispose = installOsc8LinkIds(tui);
	assert.ok(dispose);
	t.after(dispose);
	const update = (path: string) => {
		const text = `- The dressed set, real camera, plain colours:\n  ${path}`;
		f.assistant.updateContent(message([{ type: "text", text }]), true);
		tui.requestRender();
		output = "";
		screen.doRender();
	};
	update(f.path.slice(0, -1));
	assert.ok(!output.includes(uri));
	update(f.path);
	assert.equal(output.split(uri).length - 1, 2);
	const check = () => {
		const frame = tui.getScreenLines().map(stripTerminalSequences);
		const start = frame.findIndex((line) => line.trim() === first);
		assert.ok(start >= 0);
		assert.equal(frame[start + 1]?.trim(), "e-rich-layout.mp4");
		for (const y of [start, start + 1]) {
			for (const release of [false, true])
				screen.handleMouseEvent({ button: 16, x: 5, y, release });
		}
		assert.deepEqual(opened.splice(0), [uri, uri]);
	};
	check();
	update(`${f.path}\n- Its first frame repainted in the felt look:`);
	check();
	tui.scrollBy(-1);
	screen.doRender();
	check();
});

test("completion refreshes cached hits and misses without a text or width change", (t) => {
	const f = fixture(t, "old.txt");
	const next = join(f.cwd, "new.txt");
	const reply = message([{ type: "text", text: `${f.path}\n\n${next}` }]);
	f.assistant.updateContent(reply, true);
	assert.deepEqual(
		f.chat
			.render(120)
			.flatMap(links)
			.map((link) => link.text),
		[f.path],
	);
	rmSync(f.path);
	writeFileSync(next, "");
	f.assistant.updateContent(reply, false);
	assert.deepEqual(
		f.chat
			.render(120)
			.flatMap(links)
			.map((link) => link.text),
		[next],
	);
});

test("first linked frame replaces native Markdown cached before installation", (t) => {
	const f = fixture(t, "cached.txt");
	const reply = message([{ type: "text", text: f.path }]);
	f.assistant.updateContent(reply, false);
	assert.deepEqual(f.assistant.render(120).flatMap(links), []);
	assert.deepEqual(f.chat.render(120).flatMap(links), [
		{ text: f.path, target: pathToFileURL(f.path).href },
	]);
});

test("paths resolve against the session, following symlinks before parent traversal", (t) => {
	const { cwd } = fixture(t, "a.txt");
	mkdirSync(join(cwd, "deep/child"), { recursive: true });
	symlinkSync(join(cwd, "deep/child"), join(cwd, "alias"));
	writeFileSync(join(cwd, "deep/a.txt"), "");
	writeFileSync(join(cwd, "frame #1 (wide).png"), "");
	const link = createPathLinker(cwd);
	for (const [label, path] of [
		["alias/../a.txt", "deep/a.txt"],
		[`${cwd}/alias/..`, "deep"],
		["./a.txt", "a.txt"],
		["a.txt", "a.txt"],
		["frame #1 (wide).png", "frame #1 (wide).png"],
	] as const) {
		const target = pathToFileURL(join(cwd, path)).href;
		assert.deepEqual(links(link(label, true)), [{ text: label, target }]);
		const prose = label.includes(" ") ? `"${label}"` : label;
		assert.deepEqual(links(link(prose, false)), [{ text: label, target }]);
	}
	const plain = `"${cwd}/a.txt backup" and x / y and ./missing.txt`;
	assert.equal(link(plain, false), plain);
});

test("home paths and source locations keep the full label, including literal suffixes", (t) => {
	const { cwd, path } = fixture(t, "sample.ts");
	for (const name of ["HOME", "PATH"]) {
		const old = process.env[name];
		t.after(() => {
			if (old === undefined) delete process.env[name];
			else process.env[name] = old;
		});
		process.env[name] = cwd;
	}
	writeFileSync(join(cwd, "code"), "", { mode: 0o755 });
	writeFileSync(`${path}:8`, "");
	const link = createPathLinker(cwd);
	const url = pathToFileURL(path);
	const code = `vscode://file${url.pathname}`;
	for (const [label, target] of [
		["~/sample.ts", url.href],
		["sample.ts:42:5", `${code}:42:5`],
		["./sample.ts#L42", `${code}:42:1`],
		[`${path}:12`, `${code}:12:1`],
		["sample.ts:8", `${url.href}:8`],
	] as const) {
		assert.deepEqual(links(link(`See ${label}.`, false)), [
			{ text: label, target },
		]);
	}
});

test("hits and misses are reused only for the current render", (t) => {
	const { cwd, path } = fixture(t, "report.txt");
	const link = createPathLinker(cwd);
	const first = link(path, false);
	assert.notEqual(first, path);
	rmSync(path);
	assert.equal(link(path, true), first);
	const next = createPathLinker(cwd);
	assert.equal(next(path, false), path);
	writeFileSync(path, "");
	assert.equal(next(path, true), path);
});

test("only assistant prose and blockquotes gain file links across CRLF blocks", (t) => {
	const f = fixture(t, "report.txt");
	const { path } = f;
	const remote = "https://example.org/report";
	const text = [
		`$x + ${path} + y$`,
		`$$\r\nx + ${path} + y\r\n$$`,
		`[${path}](${remote})`,
		`\`cat ${path}\``,
		`\`\`\`\r\n${path}\r\n\`\`\``,
		`> Quoted\r\n> occurrence: ${path}`,
		`Plain occurrence: ${path}`,
	].join("\r\n\r\n");
	const reply = message([
		{ type: "thinking", thinking: path },
		{ type: "text", text },
	]);
	f.assistant.updateContent(reply, false);
	f.controller.completeAssistant(reply);
	const file = { target: pathToFileURL(path).href, text: path };
	const native = new AssistantMessageComponent(reply, false, f.theme);
	const checkScopes = () => {
		const rows = f.chat.render(160);
		assert.deepEqual(
			rows.map(stripTerminalSequences),
			native.render(160).map(stripTerminalSequences),
		);
		for (const row of rows) {
			const visible = stripTerminalSequences(row);
			const expected = visible.includes(remote)
				? [{ target: remote, text: path }]
				: visible.includes("occurrence:")
					? [file]
					: [];
			assert.deepEqual(links(row), expected, visible.trim());
		}
	};
	checkScopes();
	f.settle();
	checkScopes();
});
