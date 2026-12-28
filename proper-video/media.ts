import { constants, type Stats } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ContainerKind = "mp4" | "mov" | "webm" | "mkv";
export type VideoWire = "google-interactions" | "cliproxyapi-responses";

export class VideoReadError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VideoReadError";
	}
}

export const TOKENS_PER_SECOND: Readonly<Record<VideoWire, number>> = {
	"google-interactions": 75,
	"cliproxyapi-responses": 300,
};

export const DEFAULT_RESERVE_TOKENS = 16_384;
const HEADER_SNIFF_BYTES = 4096;
const READ_CHUNK_BYTES = 1024 * 1024;
const MAX_TOP_LEVEL_BOXES = 256;
const MAX_MOOV_CHILD_BOXES = 128;

// `.ts`, `.mts`, and `.cts` are intentionally excluded because they denote TypeScript sources.
const VIDEO_EXTENSIONS = new Set([
	".mp4",
	".m4v",
	".mov",
	".qt",
	".webm",
	".mkv",
	".avi",
	".mpeg",
	".mpg",
	".flv",
	".3gp",
	".3g2",
	".wmv",
	".ogv",
]);

const REJECTED_ISO_IMAGE_BRANDS = new Set([
	"heic",
	"heix",
	"hevc",
	"hevx",
	"heim",
	"heis",
	"hevm",
	"hevs",
	"mif1",
	"msf1",
	"avif",
	"avis",
	"avio",
]);

const REJECTED_ISO_AUDIO_BRANDS = new Set([
	"M4A ",
	"M4B ",
	"M4P ",
	"f4a ",
	"f4b ",
]);

const ALLOWED_ISO_VIDEO_BRANDS = new Set([
	"isom",
	"iso2",
	"iso3",
	"iso4",
	"iso5",
	"iso6",
	"iso7",
	"iso8",
	"iso9",
	"mp41",
	"mp42",
	"mp71",
	"avc1",
	"M4V ",
	"M4VH",
	"M4VP",
	"f4v ",
	"dash",
	"msdh",
	"msix",
	"cmfc",
	"3gp4",
	"3gp5",
	"3gp6",
	"3gp7",
	"3gp8",
	"3gp9",
	"3gs7",
	"3ge6",
	"3gg6",
	"mmp4",
	"qt  ",
	"ndxh",
	"ndxm",
	"ndxp",
	"ndxs",
	"ROSS",
	"XAVC",
]);

const QUICKTIME_ATOM_TYPES = new Set([
	"moov",
	"mdat",
	"wide",
	"free",
	"skip",
	"pnot",
]);

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
const NARROW_NO_BREAK_SPACE = "\u202F";

function decodeLocalInput(rawPath: string, home = homedir()): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return join(home, trimmed.slice(2));
	}
	if (/^file:\/\//iu.test(trimmed)) {
		try {
			return fileURLToPath(trimmed);
		} catch {
			return trimmed;
		}
	}
	return trimmed;
}

// @lat: [[proper-video#Guards and error redaction]]
export function isVideoPath(rawPath: string): boolean {
	if (typeof rawPath !== "string" || !rawPath.trim()) return false;
	const trimmed = rawPath.trim();
	const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
	const decoded = decodeLocalInput(withoutAt);
	const ext = extname(decoded).toLowerCase();
	return VIDEO_EXTENSIONS.has(ext);
}

function spellingVariants(filePath: string): string[] {
	const nfd = filePath.normalize("NFD");
	return [
		filePath,
		filePath.replace(/ (AM|PM)\./giu, `${NARROW_NO_BREAK_SPACE}$1.`),
		nfd,
		filePath.replace(/'/gu, "\u2019"),
		nfd.replace(/'/gu, "\u2019"),
	];
}

export function resolveVideoCandidates(
	rawPath: string,
	cwd: string,
	home = homedir(),
): string[] {
	const trimmed = rawPath.trim();
	if (!trimmed) throw new VideoReadError("Video path must not be empty.");
	const seeds =
		trimmed.startsWith("@") && trimmed.length > 1
			? [trimmed, trimmed.slice(1)]
			: [trimmed];
	const seen = new Set<string>();
	const resolved: string[] = [];
	const baseDir = decodeLocalInput(cwd, home);
	for (const seed of seeds) {
		const decoded = decodeLocalInput(seed, home);
		const forms = [
			...spellingVariants(decoded),
			...spellingVariants(decoded.replace(UNICODE_SPACES, " ")),
		];
		for (const form of forms) {
			const full = isAbsolute(form) ? resolve(form) : resolve(baseDir, form);
			if (!seen.has(full)) {
				seen.add(full);
				resolved.push(full);
			}
		}
	}
	return resolved;
}

export function mimeTypeForWire(
	container: ContainerKind,
	wire: VideoWire,
): string | undefined {
	if (wire === "google-interactions") {
		switch (container) {
			case "mp4":
				return "video/mp4";
			case "mov":
				return "video/mov";
			case "webm":
				return "video/webm";
			case "mkv":
				return undefined;
		}
	}
	switch (container) {
		case "mp4":
			return "video/mp4";
		case "mov":
			return "video/quicktime";
		case "webm":
			return "video/webm";
		case "mkv":
			return "video/x-matroska";
	}
}

export type SniffResult =
	| { ok: true; container: ContainerKind }
	| { ok: false; reason: string };

interface EbmlVint {
	value: number;
	width: number;
	unknownSize: boolean;
}

function readEbmlVint(
	buffer: Buffer,
	offset: number,
	maskLengthBit: boolean,
): EbmlVint | undefined {
	const first = buffer[offset];
	if (first === undefined || first === 0) return undefined;
	const leadingZeros = Math.clz32(first) - 24;
	const width = leadingZeros + 1;
	if (width > 8 || offset + width > buffer.length) return undefined;
	const firstMask = (1 << (7 - leadingZeros)) - 1;
	let value = maskLengthBit ? first & firstMask : first;
	let allOnes = (first & firstMask) === firstMask;
	for (let i = 1; i < width; i++) {
		const byte = buffer[offset + i];
		if (byte === undefined) return undefined;
		value = value * 256 + byte;
		if (byte !== 0xff) allOnes = false;
	}
	if (!Number.isSafeInteger(value)) return undefined;
	return { value, width, unknownSize: maskLengthBit && allOnes };
}

function decodeStrictEbmlAscii(
	buffer: Buffer,
	start: number,
	end: number,
): string | undefined {
	let trimEnd = end;
	while (trimEnd > start && buffer[trimEnd - 1] === 0) {
		trimEnd--;
	}
	for (let i = start; i < trimEnd; i++) {
		const byte = buffer[i];
		if (byte === undefined || byte < 0x20 || byte > 0x7e) {
			return undefined;
		}
	}
	return buffer.toString("latin1", start, trimEnd);
}

function sniffEbml(header: Buffer): SniffResult {
	const sizeVint = readEbmlVint(header, 4, true);
	if (!sizeVint) {
		return { ok: false, reason: "Malformed EBML header length." };
	}
	const contentStart = 4 + sizeVint.width;
	const contentEnd = sizeVint.unknownSize
		? header.length
		: Math.min(header.length, contentStart + sizeVint.value);
	let pos = contentStart;
	while (pos < contentEnd) {
		const idVint = readEbmlVint(header, pos, false);
		if (!idVint) break;
		const dataSizeVint = readEbmlVint(header, pos + idVint.width, true);
		if (!dataSizeVint || dataSizeVint.unknownSize) break;
		const valueStart = pos + idVint.width + dataSizeVint.width;
		const valueEnd = valueStart + dataSizeVint.value;
		if (valueEnd > contentEnd) break;
		if (idVint.value === 0x4282) {
			const rawDocType = decodeStrictEbmlAscii(header, valueStart, valueEnd);
			if (rawDocType === undefined) {
				return {
					ok: false,
					reason: "Malformed non-ASCII EBML DocType bytes.",
				};
			}
			const docType = rawDocType.toLowerCase();
			if (docType === "webm") return { ok: true, container: "webm" };
			if (docType === "matroska") return { ok: true, container: "mkv" };
			return {
				ok: false,
				reason: `Unsupported EBML DocType "${docType || "empty"}".`,
			};
		}
		pos = valueEnd;
	}
	return { ok: false, reason: "EBML header is missing a DocType element." };
}

function sniffIsoFtyp(header: Buffer, fileSize?: number): SniffResult {
	const size32 = header.readUInt32BE(0);
	if (size32 === 0) {
		return {
			ok: false,
			reason: "Invalid ISO ftyp box: ftyp cannot extend to end of file.",
		};
	}
	let headerSize = 8;
	let declaredSize: number;
	if (size32 === 1) {
		if (header.length < 24) {
			return { ok: false, reason: "Truncated 64-bit ISO ftyp box." };
		}
		const size64 = Number(header.readBigUInt64BE(8));
		if (!Number.isSafeInteger(size64) || size64 < 24) {
			return { ok: false, reason: "Invalid 64-bit ISO ftyp box size." };
		}
		headerSize = 16;
		declaredSize = size64;
	} else {
		if (size32 < 16) {
			return { ok: false, reason: "Invalid ISO ftyp box size." };
		}
		declaredSize = size32;
	}
	if (fileSize !== undefined && declaredSize >= fileSize) {
		return {
			ok: false,
			reason:
				"Truncated or incomplete ISO container: ftyp box fills or exceeds the file.",
		};
	}
	const boxEnd = Math.min(header.length, declaredSize);
	if (boxEnd < headerSize + 8) {
		return { ok: false, reason: "Truncated ISO ftyp brand table." };
	}
	const majorBrand = header.toString("latin1", headerSize, headerSize + 4);
	const brands = [majorBrand];
	for (let pos = headerSize + 8; pos + 4 <= boxEnd; pos += 4) {
		brands.push(header.toString("latin1", pos, pos + 4));
	}
	const imageBrand = brands.find((brand) =>
		REJECTED_ISO_IMAGE_BRANDS.has(brand),
	);
	if (imageBrand) {
		return {
			ok: false,
			reason: `ISO container holds an image format (${imageBrand.trim()}), not video.`,
		};
	}
	if (REJECTED_ISO_AUDIO_BRANDS.has(majorBrand)) {
		return {
			ok: false,
			reason: `ISO container holds audio-only media (${majorBrand.trim()}), not video.`,
		};
	}
	if (majorBrand === "qt  ") return { ok: true, container: "mov" };

	const matched = brands.filter((brand) => ALLOWED_ISO_VIDEO_BRANDS.has(brand));
	if (matched.length === 0) {
		return {
			ok: false,
			reason: `Unsupported ISO container brand "${majorBrand.trim()}".`,
		};
	}
	const onlyQuickTime = matched.every((brand) => brand === "qt  ");
	return { ok: true, container: onlyQuickTime ? "mov" : "mp4" };
}

// @lat: [[proper-video#File validation and container sniffing]]
export function sniffVideoContainer(
	header: Buffer,
	fileSize?: number,
): SniffResult {
	if (header.length < 8) {
		return {
			ok: false,
			reason: "File is too small to contain a valid video header.",
		};
	}
	if (
		header[0] === 0x1a &&
		header[1] === 0x45 &&
		header[2] === 0xdf &&
		header[3] === 0xa3
	) {
		return sniffEbml(header);
	}
	const boxType = header.toString("latin1", 4, 8);
	if (boxType === "ftyp") {
		return sniffIsoFtyp(header, fileSize);
	}
	const size32 = header.readUInt32BE(0);
	if (
		QUICKTIME_ATOM_TYPES.has(boxType) &&
		(size32 === 1 || size32 === 0 || size32 >= 8)
	) {
		return { ok: true, container: "mov" };
	}
	return {
		ok: false,
		reason:
			"Unrecognized video container header (supported: MP4, MOV, WebM, and MKV on supported routes).",
	};
}

interface BoxHeader {
	type: string;
	headerSize: number;
	boxSize: number;
}

async function readExactRange(
	handle: FileHandle,
	position: number,
	length: number,
): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(length);
	let filled = 0;
	while (filled < length) {
		const { bytesRead } = await handle.read(
			buffer,
			filled,
			length - filled,
			position + filled,
		);
		if (bytesRead === 0) break;
		filled += bytesRead;
	}
	return filled === length ? buffer : buffer.subarray(0, filled);
}

async function readBoxHeader(
	handle: FileHandle,
	offset: number,
	limitEnd: number,
): Promise<BoxHeader | undefined> {
	const remaining = limitEnd - offset;
	if (remaining < 8) return undefined;
	const head = await readExactRange(handle, offset, Math.min(16, remaining));
	if (head.length < 8) return undefined;
	const size32 = head.readUInt32BE(0);
	const type = head.toString("latin1", 4, 8);
	let headerSize = 8;
	let boxSize: number;
	if (size32 === 1) {
		if (head.length < 16) return undefined;
		const size64 = Number(head.readBigUInt64BE(8));
		if (!Number.isSafeInteger(size64)) return undefined;
		headerSize = 16;
		boxSize = size64;
	} else if (size32 === 0) {
		boxSize = remaining;
	} else {
		boxSize = size32;
	}
	if (boxSize < headerSize || offset + boxSize > limitEnd) return undefined;
	return { type, headerSize, boxSize };
}

function parseMvhdPayload(payload: Buffer): number | undefined {
	const version = payload[0];
	if (version === 0) {
		if (payload.length < 20) return undefined;
		const timescale = payload.readUInt32BE(12);
		const duration = payload.readUInt32BE(16);
		if (timescale === 0 || duration === 0 || duration === 0xffffffff) {
			return undefined;
		}
		const seconds = duration / timescale;
		return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
	}
	if (version === 1) {
		if (payload.length < 32) return undefined;
		const timescale = payload.readUInt32BE(20);
		const duration = payload.readBigUInt64BE(24);
		if (
			timescale === 0 ||
			duration === 0n ||
			duration === 0xffffffffffffffffn
		) {
			return undefined;
		}
		const seconds = Number(duration) / timescale;
		return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
	}
	return undefined;
}

export async function readIsoMetadata(
	handle: FileHandle,
	fileSize: number,
): Promise<{ hasMoov: boolean; durationSeconds: number | undefined }> {
	let offset = 0;
	let boxes = 0;
	while (offset + 8 <= fileSize && boxes < MAX_TOP_LEVEL_BOXES) {
		boxes++;
		const box = await readBoxHeader(handle, offset, fileSize);
		if (!box) break;
		if (box.type === "moov") {
			const moovEnd = offset + box.boxSize;
			let childOffset = offset + box.headerSize;
			let childBoxes = 0;
			while (childOffset + 8 <= moovEnd && childBoxes < MAX_MOOV_CHILD_BOXES) {
				childBoxes++;
				const child = await readBoxHeader(handle, childOffset, moovEnd);
				if (!child) break;
				if (child.type === "mvhd") {
					const payloadOffset = childOffset + child.headerSize;
					const payloadLen = Math.min(32, child.boxSize - child.headerSize);
					if (payloadLen <= 0) {
						return { hasMoov: true, durationSeconds: undefined };
					}
					const payload = await readExactRange(
						handle,
						payloadOffset,
						payloadLen,
					);
					return {
						hasMoov: true,
						durationSeconds: parseMvhdPayload(payload),
					};
				}
				childOffset += child.boxSize;
			}
			return { hasMoov: true, durationSeconds: undefined };
		}
		offset += box.boxSize;
	}
	return { hasMoov: false, durationSeconds: undefined };
}

export interface ContextBudget {
	contextWindow: number;
	usedTokens: number | null;
	pendingTokens: number;
	reserveTokens?: number;
}

export interface LoadVideoOptions {
	rawPath: string;
	cwd: string;
	wire: VideoWire;
	maxFileBytes: number;
	remainingRunBytes: number;
	contextBudget?: ContextBudget;
	signal?: AbortSignal;
}

export interface LoadedVideo {
	resolvedPath: string;
	filename: string;
	container: ContainerKind;
	mimeType: string;
	rawBytes: number;
	data: string;
	durationSeconds: number | undefined;
	estimatedTokens: number | undefined;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatDuration(seconds: number): string {
	const rounded = Math.max(1, Math.round(seconds));
	const hours = Math.floor(rounded / 3600);
	const mins = Math.floor((rounded % 3600) / 60);
	const secs = rounded % 60;
	if (hours > 0) {
		return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
	}
	return `${mins}:${String(secs).padStart(2, "0")}`;
}

async function openFirstExisting(
	candidates: string[],
	signal?: AbortSignal,
): Promise<{ handle: FileHandle; resolvedPath: string }> {
	const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
	let firstMissingError: unknown;
	for (const candidate of candidates) {
		throwIfAborted(signal);
		try {
			const handle = await open(candidate, openFlags);
			return { handle, resolvedPath: candidate };
		} catch (error) {
			const code =
				typeof error === "object" && error !== null && "code" in error
					? (error as { code?: unknown }).code
					: undefined;
			if (code === "ENOENT") {
				firstMissingError ??= error;
				continue;
			}
			const detail = error instanceof Error ? error.message : String(error);
			throw new VideoReadError(`Cannot open video "${candidate}": ${detail}`);
		}
	}
	const primary = candidates[0] ?? "";
	const detail =
		firstMissingError instanceof Error
			? firstMissingError.message
			: `ENOENT: no such file "${primary}"`;
	throw new VideoReadError(`Video file not found: ${detail}`);
}

async function openRegularVideoFile(
	rawPath: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{
	handle: FileHandle;
	resolvedPath: string;
	stat: Stats;
}> {
	throwIfAborted(signal);
	const { handle, resolvedPath } = await openFirstExisting(
		resolveVideoCandidates(rawPath, cwd),
		signal,
	);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) {
			throw new VideoReadError(
				`Path is not a regular file: "${resolvedPath}".`,
			);
		}
		if (stat.size <= 0) {
			throw new VideoReadError(`Video file is empty: "${resolvedPath}".`);
		}
		return { handle, resolvedPath, stat };
	} catch (error) {
		await handle.close();
		throw error;
	}
}

/** The absolute path of an existing non-empty regular video file, for models that open it themselves. */
export async function locateVideoFile(
	rawPath: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<string> {
	const { handle, resolvedPath } = await openRegularVideoFile(
		rawPath,
		cwd,
		signal,
	);
	await handle.close();
	return resolvedPath;
}

export async function loadVideoFile(
	options: LoadVideoOptions,
): Promise<LoadedVideo> {
	const { handle, resolvedPath, stat } = await openRegularVideoFile(
		options.rawPath,
		options.cwd,
		options.signal,
	);
	try {
		if (stat.size > options.maxFileBytes) {
			throw new VideoReadError(
				`Video "${basename(resolvedPath)}" is ${formatBytes(stat.size)}, exceeding the per-file limit of ${formatBytes(options.maxFileBytes)}. Trim or re-encode the clip, or raise maxFileBytes in proper-video.json.`,
			);
		}
		if (stat.size > options.remainingRunBytes) {
			throw new VideoReadError(
				`Video "${basename(resolvedPath)}" is ${formatBytes(stat.size)}, exceeding the remaining per-run video budget of ${formatBytes(Math.max(0, options.remainingRunBytes))}. Wait for the current run to finish before staging another clip.`,
			);
		}

		throwIfAborted(options.signal);
		const header = await readExactRange(
			handle,
			0,
			Math.min(stat.size, HEADER_SNIFF_BYTES),
		);
		const sniffed = sniffVideoContainer(header, stat.size);
		if (!sniffed.ok) {
			throw new VideoReadError(
				`Rejected "${basename(resolvedPath)}": ${sniffed.reason}`,
			);
		}

		let durationSeconds: number | undefined;
		if (sniffed.container === "mp4" || sniffed.container === "mov") {
			const iso = await readIsoMetadata(handle, stat.size);
			if (!iso.hasMoov) {
				throw new VideoReadError(
					`Rejected "${basename(resolvedPath)}": ISO/QuickTime container is missing a valid moov atom (file may be incomplete).`,
				);
			}
			durationSeconds = iso.durationSeconds;
		}

		const mimeType = mimeTypeForWire(sniffed.container, options.wire);
		if (!mimeType) {
			throw new VideoReadError(
				`Container "${sniffed.container}" is not supported on the ${options.wire} wire route. Convert "${basename(resolvedPath)}" to MP4 or WebM.`,
			);
		}

		const estimatedTokens =
			durationSeconds !== undefined
				? Math.max(
						1,
						Math.ceil(durationSeconds * TOKENS_PER_SECOND[options.wire]),
					)
				: undefined;
		const budget = options.contextBudget;
		if (
			estimatedTokens !== undefined &&
			budget &&
			budget.contextWindow > 0 &&
			budget.usedTokens !== null
		) {
			const reserve = budget.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
			const available = Math.max(
				0,
				budget.contextWindow -
					reserve -
					budget.usedTokens -
					budget.pendingTokens,
			);
			if (estimatedTokens > available) {
				throw new VideoReadError(
					`Video "${basename(resolvedPath)}" (${formatDuration(durationSeconds ?? 0)}, ~${estimatedTokens.toLocaleString("en-US")} tokens) exceeds the remaining context budget (~${available.toLocaleString("en-US")} tokens before compaction). Trim the clip or compact the session first.`,
				);
			}
		}

		const buffer = Buffer.allocUnsafe(stat.size);
		let offset = 0;
		while (offset < stat.size) {
			throwIfAborted(options.signal);
			const chunkLen = Math.min(READ_CHUNK_BYTES, stat.size - offset);
			const { bytesRead } = await handle.read(buffer, offset, chunkLen, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		const afterStat = await handle.stat();
		if (offset !== stat.size || afterStat.size !== stat.size) {
			throw new VideoReadError(
				`Video "${basename(resolvedPath)}" changed size while being read; retry once the file is complete.`,
			);
		}

		throwIfAborted(options.signal);
		return {
			resolvedPath,
			filename: basename(resolvedPath),
			container: sniffed.container,
			mimeType,
			rawBytes: stat.size,
			data: buffer.toString("base64"),
			durationSeconds,
			estimatedTokens,
		};
	} finally {
		await handle.close();
	}
}
