import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { openImageExternal } from "../../utils/image-viewer";
import type { InspectableImage } from "./image-inspector";

const activeDirectories = new Set<string>();

async function hasReaders(file: string): Promise<boolean> {
	try {
		const reader = Bun.spawn(["lsof", "-t", "--", file], { stdout: "pipe", stderr: "ignore" });
		const output = await new Response(reader.stdout).text();
		return Boolean(output.trim()) || (await reader.exited) !== 1;
	} catch {
		return true;
	}
}

async function removeInspectionDirectory(directory: string, readerCheck = hasReaders): Promise<void> {
	const manifestPath = path.join(directory, "retention.json");
	const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { owner: string; files: string[] };
	if (manifest.owner !== "xcsh image inspector") return;
	const expected = new Set(["retention.json", ...manifest.files.map(file => path.basename(file))]);
	if ((await fs.readdir(directory)).some(name => !expected.has(name))) return;
	for (const file of manifest.files) {
		if (path.dirname(file) !== directory || !/^[a-f0-9]{64}\.[a-z]+$/.test(path.basename(file))) return;
		const status = await fs.lstat(file);
		if (!status.isFile() || status.isSymbolicLink()) return;
		if (
			new Bun.CryptoHasher("sha256").update(await fs.readFile(file)).digest("hex") !==
			path.basename(file).split(".")[0]
		)
			return;
		if (await readerCheck(file)) return;
	}
	await fs.rm(directory, { recursive: true, force: true });
}

async function sweepInspectionFiles(): Promise<void> {
	for (const name of await fs.readdir(os.tmpdir())) {
		if (!/^xcsh-image-inspect-[a-zA-Z0-9]+$/.test(name)) continue;
		const directory = path.join(os.tmpdir(), name);
		if (activeDirectories.has(directory)) continue;
		try {
			const status = await fs.lstat(directory);
			if (!status.isDirectory() || status.isSymbolicLink() || (process.getuid && status.uid !== process.getuid()))
				continue;
			const manifest = JSON.parse(await fs.readFile(path.join(directory, "retention.json"), "utf8"));
			if (manifest.owner !== "xcsh image inspector" || Number(manifest.expiresAt) > Date.now()) continue;
			let liveOwner = false;
			try {
				process.kill(Number(manifest.pid), 0);
				liveOwner = true;
			} catch {}
			if (!manifest.closed && liveOwner) continue;
			await removeInspectionDirectory(directory);
		} catch {
			/* Keep unverified or referenced files. */
		}
	}
}

export class InspectorFiles {
	#directory?: Promise<string>;
	#files = new Set<string>();
	#opened = new Set<string>();
	#operations = new Set<Promise<boolean>>();
	#tail: Promise<unknown> = Promise.resolve();
	#closed = false;
	constructor(
		private viewer = openImageExternal,
		private readerCheck = hasReaders,
	) {}

	open(image: InspectableImage): Promise<boolean> {
		if (this.#closed) return Promise.resolve(false);
		const operation = this.#tail.then(async () => {
			this.#directory ??= sweepInspectionFiles().then(() =>
				fs.mkdtemp(path.join(os.tmpdir(), "xcsh-image-inspect-")),
			);
			const directory = await this.#directory;
			activeDirectories.add(directory);
			await fs.chmod(directory, 0o700);
			const bytes = Buffer.from(image.data, "base64");
			const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
			const extension =
				(
					{
						"image/png": "png",
						"image/jpeg": "jpg",
						"image/webp": "webp",
						"image/gif": "gif",
						"image/bmp": "bmp",
						"image/tiff": "tiff",
						"image/svg+xml": "svg",
					} as Record<string, string>
				)[image.mimeType] ?? "img";
			const file = path.join(directory, `${hash}.${extension}`);
			if (!this.#files.has(file)) {
				await fs.writeFile(file, bytes, { mode: 0o600 });
				this.#files.add(file);
			}
			await fs.writeFile(
				path.join(directory, "retention.json"),
				JSON.stringify({
					owner: "xcsh image inspector",
					pid: process.pid,
					closed: false,
					purpose: "External image viewer",
					releaseCondition: "Inspector closed and no viewer reads these files",
					expiresAt: Date.now() + 24 * 60 * 60 * 1000,
					files: [...this.#files],
				}),
				{ mode: 0o600 },
			);
			const opened = !this.#closed && (await this.viewer(file));
			if (opened) this.#opened.add(file);
			return opened;
		});
		this.#tail = operation.catch(() => {});
		this.#operations.add(operation);
		void operation.then(
			() => this.#operations.delete(operation),
			() => this.#operations.delete(operation),
		);
		return operation;
	}

	async close(): Promise<void> {
		this.#closed = true;
		await Promise.allSettled([...this.#operations]);
		if (!this.#directory) return;
		const directory = await this.#directory;
		activeDirectories.delete(directory);
		const manifestPath = path.join(directory, "retention.json");
		const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
		await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, closed: true }), { mode: 0o600 });
		// A system viewer may defer reading after its launcher exits. Keep opened
		// sources until the bounded expiry sweep can verify that no viewer reads them.
		if (!this.#opened.size) await removeInspectionDirectory(directory, this.readerCheck);
	}
}
