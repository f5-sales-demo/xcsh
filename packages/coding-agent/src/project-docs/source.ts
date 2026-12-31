import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { chmod, mkdir, open, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { readBoundedFile } from "../utils/bounded-file";
import { DOCS_IMAGE, MAX_DOCS_IMAGE_BYTES } from "./media";

export const DOCS_HOMEPAGES = ["index.mdx", "en/index.mdx", "index.md", "en/index.md"];

export function docsIdentity(path: string): string | undefined {
	try {
		const stat = lstatSync(path, { bigint: true });
		if (stat.isDirectory()) return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
	} catch {
		return;
	}
}

export function docsHomepage(root: string): string | undefined {
	return DOCS_HOMEPAGES.find(file => {
		try {
			return lstatSync(join(root, file)).isFile();
		} catch {
			return false;
		}
	});
}

export async function snapshotDocs(root: string, destination?: string, nativePreview = false): Promise<string> {
	const hash = createHash("sha256");
	async function visit(directory: string): Promise<void> {
		const entries = await readdir(directory, { withFileTypes: true });
		entries.sort((left, right) => left.name.localeCompare(right.name));
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const image = nativePreview && DOCS_IMAGE.test(entry.name);
			if (nativePreview && !entry.isDirectory() && (!entry.isFile() || (!image && !/\.mdx?$/iu.test(entry.name))))
				continue;
			const file = join(directory, entry.name);
			const name = relative(root, file);
			hash.update(JSON.stringify(name));
			if (entry.isDirectory()) {
				hash.update("/");
				if (destination) await mkdir(join(destination, name));
				await visit(file);
			} else if (entry.isFile()) {
				const handle = await open(
					file,
					constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
				);
				try {
					const stat = await handle.stat();
					if (!stat.isFile()) throw new Error("Docs changed during snapshot");
					if (image && stat.size > MAX_DOCS_IMAGE_BYTES) continue;
					const content = image
						? await readBoundedFile(handle, stat.size, MAX_DOCS_IMAGE_BYTES)
						: await handle.readFile();
					hash.update(createHash("sha256").update(content).digest());
					if (destination) {
						const output = join(destination, name);
						await Bun.write(output, content);
						await chmod(output, 0o600);
					}
				} finally {
					await handle.close();
				}
			}
		}
	}
	if (destination) await mkdir(destination, { mode: 0o700 });
	await visit(root);
	return hash.digest("hex");
}
