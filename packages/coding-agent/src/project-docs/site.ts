import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export interface DocsSite {
	origin: string;
	headers: Record<string, string>;
	hasRoute(path: string): Promise<boolean>;
	close(): Promise<void>;
}

async function siteFile(root: string, path: string): Promise<string | undefined> {
	try {
		const name = decodeURIComponent(path);
		if (name.includes("\\") || name.split("/").some(part => part.startsWith("."))) return;
		const requested = join(root, name);
		const stat = await lstat(requested);
		const file = await realpath(stat.isDirectory() ? join(requested, "index.html") : requested);
		const member = relative(root, file);
		if (member === ".." || member.startsWith(`..${sep}`) || isAbsolute(member)) return;
		if ((await lstat(file)).isFile()) return file;
	} catch {
		// Missing files and invalid URL encodings are both 404s.
	}
}

export async function serveDocs(directory: string): Promise<DocsSite> {
	const root = await realpath(directory);
	const token = randomUUID();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.headers.get("X-Xcsh-Docs") !== token) return new Response(null, { status: 404 });
			if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
			const file = await siteFile(root, new URL(request.url).pathname);
			if (!file) return new Response(null, { status: 404 });
			const body = Bun.file(file);
			return new Response(request.method === "HEAD" ? null : body, {
				headers: {
					"Content-Type": body.type || "application/octet-stream",
					"X-Content-Type-Options": "nosniff",
					"Cache-Control": "no-store",
					"Content-Security-Policy":
						"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; " +
						"style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self'; " +
						"base-uri 'self'; form-action 'self'; object-src 'none'",
				},
			});
		},
	});
	return {
		origin: server.url.origin,
		headers: { "X-Xcsh-Docs": token },
		hasRoute: async path => !!(await siteFile(root, path)),
		close: () => server.stop(true),
	};
}
