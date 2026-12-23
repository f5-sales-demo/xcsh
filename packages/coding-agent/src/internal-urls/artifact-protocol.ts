/**
 * Protocol handler for artifact:// URLs.
 *
 * Resolves artifact IDs to files in the session artifacts directory.
 * Unlike agent://, artifacts are raw text with no JSON extraction.
 *
 * URL form:
 * - artifact://<id> - Full artifact content
 *
 * Pagination is handled by the read tool via offset/limit parameters.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@f5-sales-demo/pi-utils";
import { legacySecurityEventArtifact } from "../services/xcsh-security-telemetry";
import type { InternalResource, InternalUrl, ProtocolHandler } from "./types";

export interface ArtifactProtocolOptions {
	/**
	 * Returns the artifacts directory path, or null if no session.
	 */
	getArtifactsDir: () => string | null;
	/** Current session identifier for links that bind to their source session. */
	getSessionId?: () => string;
	/** Read through the verified session's artifact store without exposing its path. */
	readArtifact?: (id: string) => Promise<string | undefined>;
}

/**
 * List available artifact IDs in the directory.
 */
async function listAvailableArtifacts(artifactsDir: string): Promise<string[]> {
	try {
		const files = await fs.readdir(artifactsDir);
		return files
			.filter(f => /^\d+\./.test(f))
			.map(f => f.split(".")[0])
			.sort((a, b) => Number(a) - Number(b));
	} catch {
		return [];
	}
}

/**
 * Handler for artifact:// URLs.
 *
 * Resolves numeric artifact IDs to their text content.
 * Artifacts are created by tools when output is truncated.
 */
export class ArtifactProtocolHandler implements ProtocolHandler {
	readonly scheme = "artifact";

	constructor(private readonly options: ArtifactProtocolOptions) {}

	async resolve(url: InternalUrl): Promise<InternalResource> {
		const artifactsDir = this.options.getArtifactsDir();
		if (!artifactsDir && !this.options.readArtifact) {
			throw new Error("No session - artifacts unavailable");
		}

		// Extract artifact ID from host
		const id = url.rawHost || url.hostname;
		if (!id) {
			throw new Error("artifact:// URL requires a numeric ID: artifact://0");
		}

		// Validate ID is numeric
		if (!/^\d+$/.test(id)) {
			throw new Error(`artifact:// ID must be numeric, got: ${id}`);
		}

		const session = url.searchParams.get("session");
		if (session !== null && session !== this.options.getSessionId?.())
			throw new Error(`Artifact ${id} is unavailable in this session.`);
		let artifact: Pick<InternalResource, "content" | "sourcePath">;
		if (this.options.readArtifact) {
			const content = await this.options.readArtifact(id);
			if (content === undefined) throw new Error(`Artifact ${id} is unavailable in this session.`);
			artifact = { content };
		} else {
			artifact = await this.#readArtifactFile(artifactsDir!, id);
		}

		if (session !== null && session !== this.options.getSessionId?.())
			throw new Error(`Artifact ${id} is unavailable in this session.`);
		return {
			...artifact,
			url: url.href,
			contentType: "text/plain",
			size: Buffer.byteLength(artifact.content, "utf-8"),
		};
	}

	async #readArtifactFile(artifactsDir: string, id: string): Promise<{ content: string; sourcePath?: string }> {
		// Check directory exists and find file matching ID prefix
		let files: string[];
		try {
			files = await fs.readdir(artifactsDir);
		} catch (err) {
			if (isEnoent(err)) {
				throw new Error("No artifacts directory found");
			}
			throw err;
		}

		const match = files.find(f => f.startsWith(`${id}.`));

		if (!match) {
			const available = await listAvailableArtifacts(artifactsDir);
			const availableStr = available.length > 0 ? available.join(", ") : "none";
			throw new Error(`Artifact ${id} not found. Available: ${availableStr}`);
		}

		const filePath = path.join(artifactsDir, match);
		const text = await Bun.file(filePath).text();
		const projected = match.endsWith(".xcsh_api.log") ? legacySecurityEventArtifact(text) : undefined;
		return projected === undefined ? { content: text, sourcePath: filePath } : { content: projected };
	}
}
