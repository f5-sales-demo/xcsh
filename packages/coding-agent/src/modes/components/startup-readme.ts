import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Markdown } from "@f5-sales-demo/pi-tui";
import { classifyStartFolder, defaultStartFolderDeps } from "../../discovery/start-folder";
import { getMarkdownTheme } from "../theme/theme";

const MAX_README_BYTES = 64 * 1024;

export async function loadStartupReadme(cwd: string, quiet: boolean): Promise<Markdown | undefined> {
	if (quiet) return;
	try {
		const signal = AbortSignal.timeout(1_000);
		const root = await defaultStartFolderDeps.repoRoot(cwd, signal);
		if (!root) return;
		const origin = await defaultStartFolderDeps.originUrl(cwd, signal);
		if (classifyStartFolder(root, origin).kind !== "github") return;

		const filename = path.join(await realpath(root), "README.md");
		const candidate = await lstat(filename);
		if (!candidate.isFile()) return;
		const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const opened = await file.stat();
			if (!opened.isFile() || opened.ino !== candidate.ino || opened.dev !== candidate.dev) return;

			const bytes = Buffer.alloc(MAX_README_BYTES + 1);
			let length = 0;
			while (length < bytes.length) {
				const read = await file.read(bytes, length, bytes.length - length, length);
				if (!read.bytesRead) break;
				length += read.bytesRead;
			}
			const truncated = length > MAX_README_BYTES;
			const text = new TextDecoder().decode(bytes.subarray(0, Math.min(length, MAX_README_BYTES)), {
				stream: truncated,
			});
			const cleaned = stripVTControlCharacters(text)
				.replace(/\r\n/gu, "\n")
				.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "");
			if (!cleaned.trim()) return;
			const markdownTheme = getMarkdownTheme();
			markdownTheme.getMermaidAscii = undefined;
			markdownTheme.renderMermaidBlock = undefined;
			return new Markdown(truncated ? `${cleaned}\n\n[README truncated]` : cleaned, 1, 0, markdownTheme, undefined, {
				interactiveLink: () => false,
			});
		} finally {
			await file.close();
		}
	} catch {
		// Repository documentation is optional. An unreadable file must not block startup.
		return undefined;
	}
}
