import { createWriteStream } from "node:fs";
import { link as hardlink, lstat, mkdir, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, posix } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extract } from "tar-stream";

export function safeArchivePath(name: string): string {
	if (
		!name ||
		name.includes("\\") ||
		name.includes("\0") ||
		name.startsWith("/") ||
		/^[a-z]:/i.test(name) ||
		name.split("/").includes("..")
	)
		throw new Error("Unsafe archive extraction path");
	const normalized = posix.normalize(name);
	if (normalized === "." || normalized.startsWith("../")) throw new Error("Unsafe archive extraction path");
	return normalized.replace(/\/$/, "");
}
export async function unpackTarGzip(source: Readable, stage: string, baseDir: string, signal: AbortSignal) {
	const archive = extract();
	const pendingLinks: { path: string; target: string; hard: boolean }[] = [];
	const seen = new Set<string>();
	let total = 0;
	let entries = 0;
	archive.on("entry", (header, stream, next) => {
		stream.on("error", error => archive.destroy(error));
		void (async () => {
			signal.throwIfAborted();
			const name = safeArchivePath(header.name);
			if ((name !== baseDir && !name.startsWith(`${baseDir}/`)) || seen.has(name) || ++entries > 100_000)
				throw new Error("Unsafe or duplicate archive extraction path");
			seen.add(name);
			total += header.size ?? 0;
			if (total > 2 * 1024 ** 3) throw new Error("Archive extraction size limit exceeded");
			const path = join(stage, name);
			if (header.type === "directory") {
				await mkdir(path, { recursive: true, mode: 0o700 });
				stream.resume();
			} else if (header.type === "file" || header.type === "contiguous-file") {
				await mkdir(dirname(path), { recursive: true, mode: 0o700 });
				await pipeline(stream, createWriteStream(path, { flags: "wx", mode: (header.mode ?? 0o600) & 0o777 }), {
					signal,
				});
			} else if (header.type === "symlink" || header.type === "link") {
				const target = header.linkname ?? "";
				if (!target || isAbsolute(target) || target.includes("\\") || target.includes("\0"))
					throw new Error("Unsafe archive link");
				const resolved =
					header.type === "link"
						? safeArchivePath(target)
						: posix.normalize(posix.join(posix.dirname(name), target));
				if (!resolved.startsWith(`${baseDir}/`) && resolved !== baseDir)
					throw new Error("Unsafe archive link target");
				pendingLinks.push({
					path,
					target: header.type === "link" ? join(stage, resolved) : target,
					hard: header.type === "link",
				});
				stream.resume();
			} else throw new Error("Unsupported archive entry type");
		})().then(
			() => next(),
			error => {
				stream.destroy(error);
				archive.destroy(error);
			},
		);
	});
	await pipeline(source, createGunzip(), archive, { signal });
	// No deferred link may be an ancestor of any other entry, including another link.
	const relativeLinks = pendingLinks.map(item => item.path.slice(stage.length + 1));
	for (const linkPath of relativeLinks)
		if ([...seen].some(name => name.startsWith(`${linkPath}/`))) throw new Error("Unsafe archive link ancestor");
	// Create links only after extraction; no extracted file can traverse a symlink.
	for (const item of pendingLinks) {
		signal.throwIfAborted();
		await mkdir(dirname(item.path), { recursive: true, mode: 0o700 });
		if (item.hard) {
			if (!(await lstat(item.target)).isFile()) throw new Error("Unsafe archive hard link");
			await hardlink(item.target, item.path);
		} else await symlink(item.target, item.path);
	}
}
