import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const SCIM_ROOT = "/api/scim/namespaces/system/v2";
export const SCIM_VALIDATION_PATH = `${SCIM_ROOT}/Users?count=1`;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;
const SCIM_READ_PATH = /^\/(?:Users|Groups|Schemas|ResourceTypes)(?:\/[^/]+)?$|^\/ServiceProviderConfig$/;

export function httpsOrigin(endpoint: string): string | undefined {
	try {
		const url = new URL(endpoint);
		if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
	} catch {
		// Invalid endpoint.
	}
}

export function isScimPath(path: string): boolean {
	if (!path.startsWith("/")) return false;
	try {
		return /^\/api\/scim(?:\/|$)/i.test(new URL(`https://validation.invalid${path}`).pathname);
	} catch {
		return false;
	}
}

export function scimReadUrl(origin: string, path: string, idParam?: string): URL | undefined {
	let value = path;
	if (idParam !== undefined) {
		try {
			value = path.replace("{id}", () => encodeURIComponent(idParam));
		} catch {
			return;
		}
	}
	if (!value.startsWith(`${SCIM_ROOT}/`) || /[#\\\u0000-\u0020\u007f]/.test(value)) return;
	const pathname = value.split("?", 1)[0]!;
	const route = pathname.slice(SCIM_ROOT.length);
	if (!SCIM_READ_PATH.test(route)) return;
	try {
		const id = route.split("/")[2];
		if (id !== undefined) {
			const decoded = decodeURIComponent(id);
			if (decoded === "." || decoded === ".." || /[%/#?\\{}\u0000-\u001f\u007f]/.test(decoded)) return;
		}
		const url = new URL(value, origin);
		if (url.origin === origin && url.pathname === pathname) return url;
	} catch {
		// Invalid URL or encoded identifier.
	}
}

export function isScimToken(value: unknown): value is string {
	return typeof value === "string" && BEARER_TOKEN.test(value);
}

export interface ScimBinding {
	fileKey: string;
	revision: string;
	origin: string;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** Anchor the binding to the actual saved file. A replaced file cannot inherit a credential. */
export function scimBinding(file: string, origin: string): ScimBinding | undefined {
	try {
		const stats = fs.lstatSync(file, { bigint: true });
		if (!stats.isFile()) return;
		const fileKey = hash(fs.realpathSync(file));
		const revision = hash(
			[
				fileKey,
				origin,
				stats.dev,
				stats.ino,
				stats.birthtimeNs,
				stats.mtimeNs,
				hash(fs.readFileSync(file, "utf8")),
			].join("\n"),
		);
		return { fileKey, revision, origin };
	} catch {
		// Missing or inaccessible saved context.
	}
}

export class ScimCredentialStore {
	readonly #directory: string;

	constructor(configDir: string) {
		this.#directory = path.join(configDir, "scim-credentials");
	}

	#file(binding: ScimBinding): string {
		return path.join(this.#directory, `${binding.fileKey}-${binding.revision}.json`);
	}

	#isPrivate(stats: fs.Stats): boolean {
		return process.getuid === undefined || (stats.uid === process.getuid() && (stats.mode & 0o077) === 0);
	}

	read(binding: ScimBinding): string | undefined {
		try {
			const dir = fs.lstatSync(this.#directory);
			if (!dir.isDirectory() || !this.#isPrivate(dir)) return;
			const descriptor = fs.openSync(this.#file(binding), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
			try {
				const stats = fs.fstatSync(descriptor);
				if (!stats.isFile() || !this.#isPrivate(stats)) return;
				const entry = JSON.parse(fs.readFileSync(descriptor, "utf8"));
				if (entry.revision === binding.revision && entry.origin === binding.origin && isScimToken(entry.token))
					return entry.token;
			} finally {
				fs.closeSync(descriptor);
			}
		} catch {
			// Missing, inaccessible or malformed credential.
		}
	}

	write(binding: ScimBinding, token: string): void {
		fs.mkdirSync(this.#directory, { mode: 0o700, recursive: true });
		const dir = fs.lstatSync(this.#directory);
		if (!dir.isDirectory() || !this.#isPrivate(dir)) throw new Error("SCIM credential directory must be private.");
		const scratch = fs.mkdtempSync(path.join(this.#directory, ".write-"));
		try {
			const temporary = path.join(scratch, "credential");
			fs.writeFileSync(temporary, JSON.stringify({ revision: binding.revision, origin: binding.origin, token }), {
				mode: 0o600,
				flag: "wx",
			});
			fs.renameSync(temporary, this.#file(binding));
		} finally {
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	}

	remove(binding: ScimBinding): void {
		if (!fs.existsSync(this.#directory)) return;
		const dir = fs.lstatSync(this.#directory);
		if (!dir.isDirectory() || !this.#isPrivate(dir)) throw new Error("SCIM credential directory must be private.");
		fs.rmSync(this.#file(binding), { force: true });
	}
}

export function fetchScim(url: URL, token: string, signal: AbortSignal, requestId?: string): Promise<Response> {
	return fetch(url.href, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/scim+json",
			...(requestId ? { "X-Request-ID": requestId } : {}),
		},
		redirect: "manual",
		signal,
	});
}

export function scimStatusGuidance(status: number): string {
	if (status === 401)
		return "SCIM authentication failed. Set or validate the dedicated credential with `xcsh context scim`.";
	if (status === 403) return "SCIM access was denied. Check the dedicated credential's tenant and SCIM permissions.";
	if (status >= 300 && status < 400) return "SCIM redirects are disabled. Check the saved tenant HTTPS origin.";
	return "The SCIM read failed.";
}
