import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	isVideoPath,
	loadVideoFile,
	mimeTypeForWire,
	readIsoMetadata,
	resolveVideoCandidates,
	sniffVideoContainer,
	VideoReadError,
} from "../media.ts";
import {
	makeBox,
	makeBox64,
	makeEbmlContainer,
	makeFtyp,
	makeMvhdV0,
	makeMvhdV1,
	makeSyntheticMp4,
} from "./fixture.ts";

// @lat: [[proper-video/tests#Container sniffing]]
test("container sniffer distinguishes MP4, MOV, WebM, and MKV while rejecting incomplete, corrupted, image, audio, and spoofed files", async () => {
	assert.deepEqual(sniffVideoContainer(makeSyntheticMp4()), {
		ok: true,
		container: "mp4",
	});
	assert.deepEqual(sniffVideoContainer(makeFtyp("qt  ", ["qt  "])), {
		ok: true,
		container: "mov",
	});
	assert.deepEqual(sniffVideoContainer(makeEbmlContainer("webm")), {
		ok: true,
		container: "webm",
	});
	assert.deepEqual(sniffVideoContainer(makeEbmlContainer("matroska", 2)), {
		ok: true,
		container: "mkv",
	});

	for (const imageBrand of ["heic", "avif", "mif1"]) {
		const res = sniffVideoContainer(makeFtyp(imageBrand, ["mif1"]));
		assert.equal(res.ok, false);
		assert.match(res.reason, /image format/iu);
	}
	// Compatible brand table holding HEIF/AVIF brands under `isom` major brand must also fail
	const spoofedAvifCompat = sniffVideoContainer(
		makeFtyp("isom", ["avif", "mif1"]),
	);
	assert.equal(spoofedAvifCompat.ok, false);
	assert.match(spoofedAvifCompat.reason, /image format/iu);

	for (const audioBrand of ["M4A ", "f4a "]) {
		const res = sniffVideoContainer(makeFtyp(audioBrand, ["isom"]));
		assert.equal(res.ok, false);
		assert.match(res.reason, /audio-only/iu);
	}

	// Zero-sized EOF ftyp and oversized ftyp (>= fileSize) fail validation
	const zeroSizeFtyp = Buffer.from(makeFtyp("isom"));
	zeroSizeFtyp.writeUInt32BE(0, 0);
	const zeroRes = sniffVideoContainer(zeroSizeFtyp, zeroSizeFtyp.length);
	assert.equal(zeroRes.ok, false);
	assert.match(zeroRes.reason, /cannot extend to end of file/u);

	const onlyFtyp = makeFtyp("isom");
	const ftypOnlyRes = sniffVideoContainer(onlyFtyp, onlyFtyp.length);
	assert.equal(ftypOnlyRes.ok, false);
	assert.match(ftypOnlyRes.reason, /fills or exceeds the file/u);

	// Corrupted high-bit EBML DocType bytes (`0xf7 0xe5 0xe2 0xed`, which 7-bit masking would turn into "webm") fail
	const highBitDocType = makeEbmlContainer("\xf7\xe5\xe2\xed");
	const highBitRes = sniffVideoContainer(highBitDocType);
	assert.equal(highBitRes.ok, false);
	assert.match(highBitRes.reason, /non-ASCII EBML DocType/u);

	const badEbml = sniffVideoContainer(makeEbmlContainer("unknown_type"));
	assert.equal(badEbml.ok, false);
	assert.match(badEbml.reason, /Unsupported EBML DocType/u);

	const spoofed = sniffVideoContainer(
		Buffer.from("plain text pretending to be an mp4 file"),
	);
	assert.equal(spoofed.ok, false);

	assert.equal(mimeTypeForWire("mov", "google-interactions"), "video/mov");
	assert.equal(
		mimeTypeForWire("mov", "cliproxyapi-responses"),
		"video/quicktime",
	);
	assert.equal(mimeTypeForWire("mkv", "google-interactions"), undefined);
	assert.equal(
		mimeTypeForWire("mkv", "cliproxyapi-responses"),
		"video/x-matroska",
	);

	const dir = await mkdtemp(join(tmpdir(), "proper-video-qt-"));
	try {
		// Classic ftyp-less QuickTime with moov succeeds
		const validQt = join(dir, "legacy.mov");
		await writeFile(
			validQt,
			Buffer.concat([
				makeBox("wide", Buffer.alloc(0)),
				makeBox("mdat", Buffer.alloc(16, 1)),
				makeBox("moov", makeMvhdV0(1000, 4000)),
			]),
		);
		const loaded = await loadVideoFile({
			rawPath: validQt,
			cwd: dir,
			wire: "google-interactions",
			maxFileBytes: 1024 * 1024,
			remainingRunBytes: 1024 * 1024,
		});
		assert.equal(loaded.container, "mov");
		assert.equal(loaded.mimeType, "video/mov");
		assert.equal(loaded.durationSeconds, 4);

		// Incomplete MP4 (`ftyp` + `mdat` with no `moov`) AND `moov`-less QuickTime both fail fast!
		const incompleteMp4 = join(dir, "unfinished.mp4");
		await writeFile(
			incompleteMp4,
			Buffer.concat([
				makeFtyp("isom"),
				makeBox("mdat", Buffer.alloc(64, 0x22)),
			]),
		);
		await assert.rejects(
			loadVideoFile({
				rawPath: incompleteMp4,
				cwd: dir,
				wire: "google-interactions",
				maxFileBytes: 1024 * 1024,
				remainingRunBytes: 1024 * 1024,
			}),
			/missing a valid moov atom/u,
		);

		const fakeQt = join(dir, "fake.mov");
		await writeFile(fakeQt, makeBox("free", Buffer.alloc(24, 0)));
		await assert.rejects(
			loadVideoFile({
				rawPath: fakeQt,
				cwd: dir,
				wire: "google-interactions",
				maxFileBytes: 1024 * 1024,
				remainingRunBytes: 1024 * 1024,
			}),
			/missing a valid moov atom/u,
		);

		const mkvPath = join(dir, "clip.mkv");
		await writeFile(mkvPath, makeEbmlContainer("matroska"));
		await assert.rejects(
			loadVideoFile({
				rawPath: mkvPath,
				cwd: dir,
				wire: "google-interactions",
				maxFileBytes: 1024 * 1024,
				remainingRunBytes: 1024 * 1024,
			}),
			/not supported on the google-interactions wire route/u,
		);
		const mkvOnProxy = await loadVideoFile({
			rawPath: mkvPath,
			cwd: dir,
			wire: "cliproxyapi-responses",
			maxFileBytes: 1024 * 1024,
			remainingRunBytes: 1024 * 1024,
		});
		assert.equal(mkvOnProxy.mimeType, "video/x-matroska");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// @lat: [[proper-video/tests#ISO duration and budgets]]
test("ISO duration parser, path guards, and pre-flight budgets handle edge cases safely", async () => {
	assert.equal(isVideoPath("recordings/Demo.MP4"), true);
	assert.equal(isVideoPath("@recordings/clip.webm"), true);
	assert.equal(
		isVideoPath(pathToFileURL("/tmp/Screen Recording.MOV").href),
		true,
	);
	assert.equal(isVideoPath("src/index.ts"), false);
	assert.equal(isVideoPath("src/module.mts"), false);
	assert.equal(isVideoPath("src/common.cts"), false);

	const dir = await mkdtemp(join(tmpdir(), "proper-video-iso-"));
	try {
		// 1. moov after mdat with 64-bit box header, preceding udta box, and version-1 mvhd
		const eofMp4Path = join(dir, "eof64.mp4");
		const moovWithSiblingFirst = Buffer.concat([
			makeBox("udta", Buffer.alloc(24, 0)),
			makeMvhdV1(1000, 12_500n),
		]);
		const eofBytes = Buffer.concat([
			makeFtyp("isom"),
			makeBox64("mdat", Buffer.alloc(128, 0xaa)),
			makeBox64("moov", moovWithSiblingFirst),
		]);
		await writeFile(eofMp4Path, eofBytes);
		const h1 = await open(eofMp4Path, "r");
		try {
			const meta = await readIsoMetadata(h1, eofBytes.length);
			assert.equal(meta.hasMoov, true);
			assert.equal(meta.durationSeconds, 12.5);
		} finally {
			await h1.close();
		}

		// 2. Malformed zero-progress box size (< headerSize) and zero timescale terminate cleanly
		const corruptPath = join(dir, "corrupt.mp4");
		const badHeader = Buffer.alloc(16);
		badHeader.writeUInt32BE(4, 0);
		badHeader.write("free", 4, 4, "latin1");
		await writeFile(corruptPath, Buffer.concat([makeFtyp("isom"), badHeader]));
		const h2 = await open(corruptPath, "r");
		try {
			const meta = await readIsoMetadata(h2, 40);
			assert.equal(meta.hasMoov, false);
			assert.equal(meta.durationSeconds, undefined);
		} finally {
			await h2.close();
		}

		const zeroScalePath = join(dir, "zeroscale.mp4");
		const zeroScaleBytes = Buffer.concat([
			makeFtyp("isom"),
			makeBox("moov", makeMvhdV0(0, 5000)),
		]);
		await writeFile(zeroScalePath, zeroScaleBytes);
		const h3 = await open(zeroScalePath, "r");
		try {
			const meta = await readIsoMetadata(h3, zeroScaleBytes.length);
			assert.equal(meta.hasMoov, true);
			assert.equal(meta.durationSeconds, undefined);
		} finally {
			await h3.close();
		}

		// 3. Token pre-flight budget rejects when clip exceeds remaining room before compaction
		const longClipPath = join(dir, "long.mp4");
		await writeFile(
			longClipPath,
			makeSyntheticMp4({ durationSeconds: 600, moovAfterMdat: true }),
		);
		await assert.rejects(
			loadVideoFile({
				rawPath: longClipPath,
				cwd: dir,
				wire: "google-interactions",
				maxFileBytes: 10 * 1024 * 1024,
				remainingRunBytes: 10 * 1024 * 1024,
				contextBudget: {
					contextWindow: 100_000,
					usedTokens: 60_000,
					pendingTokens: 10_000,
					reserveTokens: 16_384,
				},
			}),
			/exceeds the remaining context budget/u,
		);

		// Post-compaction `usedTokens: null` treats token estimate as advisory and loads normally.
		const advisoryLoaded = await loadVideoFile({
			rawPath: longClipPath,
			cwd: dir,
			wire: "google-interactions",
			maxFileBytes: 10 * 1024 * 1024,
			remainingRunBytes: 10 * 1024 * 1024,
			contextBudget: {
				contextWindow: 100_000,
				usedTokens: null,
				pendingTokens: 0,
			},
		});
		assert.equal(advisoryLoaded.durationSeconds, 600);
		assert.equal(advisoryLoaded.estimatedTokens, 45_000);

		// 4. Rejects directory, empty file, per-file cap, and per-run cap
		const subDir = join(dir, "folder.mp4");
		await mkdir(subDir);
		await assert.rejects(
			loadVideoFile({
				rawPath: subDir,
				cwd: dir,
				wire: "google-interactions",
				maxFileBytes: 1024 * 1024,
				remainingRunBytes: 1024 * 1024,
			}),
			VideoReadError,
		);

		const emptyFile = join(dir, "empty.mp4");
		await writeFile(emptyFile, Buffer.alloc(0));
		await assert.rejects(
			loadVideoFile({
				rawPath: emptyFile,
				cwd: dir,
				wire: "google-interactions",
				maxFileBytes: 1024 * 1024,
				remainingRunBytes: 1024 * 1024,
			}),
			/empty/u,
		);

		await assert.rejects(
			loadVideoFile({
				rawPath: longClipPath,
				cwd: dir,
				wire: "google-interactions",
				maxFileBytes: 32,
				remainingRunBytes: 1024 * 1024,
			}),
			/per-file limit/u,
		);

		await assert.rejects(
			loadVideoFile({
				rawPath: longClipPath,
				cwd: dir,
				wire: "google-interactions",
				maxFileBytes: 1024 * 1024,
				remainingRunBytes: 32,
			}),
			/remaining per-run video budget/u,
		);

		// 5. macOS narrow no-break space before AM/PM, `@` prefix, and platform-native home expansion
		const macClip = join(dir, "Screen Recording at 10.05.12\u202FAM.mp4");
		await writeFile(macClip, makeSyntheticMp4({ durationSeconds: 2 }));
		const macLoaded = await loadVideoFile({
			rawPath: "@Screen Recording at 10.05.12 AM.mp4",
			cwd: dir,
			wire: "google-interactions",
			maxFileBytes: 1024 * 1024,
			remainingRunBytes: 1024 * 1024,
		});
		assert.equal(macLoaded.resolvedPath, macClip);

		const fakeHome = join(dir, "fakehome");
		const candidates = resolveVideoCandidates("~/clip.mp4", dir, fakeHome);
		assert.equal(candidates[0], join(fakeHome, "clip.mp4"));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
