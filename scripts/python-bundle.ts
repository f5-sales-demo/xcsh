import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { BunPlugin } from "bun";
import { unpackTarGzip } from "../packages/coding-agent/src/host/tar-gzip";
import { pythonInventory } from "../packages/coding-agent/src/ipy/python-inventory";

const release = "20261215";
const version = "3.14.11";
const targets: Record<string, [triple: string, sha256: string]> = {
	"darwin-arm64": ["aarch64-apple-darwin", "31560ea435133f1f81691492e56a84471e618ce242a835eb87e24c79c57c993c"],
	"darwin-x64": ["x86_64-apple-darwin", "9e108fdb39f20ebcd1e618c3ece8d34e9b98731429e5f81729c867e94604b191"],
	"linux-arm64": ["aarch64-unknown-linux-gnu", "0d5e1d3b73331d78d11d2d8653f20fb6efb1ac2fac62845cd7fdd87dc2da2758"],
	"linux-x64": ["x86_64-unknown-linux-gnu", "af8720bd1e0d71d84f3da6cbf0d8ac93fc1bc381e868f173c880a3f134bd0b19"],
	"linux-arm64-musl": ["aarch64-unknown-linux-musl", "a9c3edce9dbf8ebebabec2f3c4cae02953f2f4d85bb6d9ae1962bf614720a56e"],
	"linux-x64-musl": ["x86_64-unknown-linux-musl", "9e78ba6b59e5d13fc9055d96908a6c15611e414d89ef9513debc6e5e7159f8f4"],
	"win32-x64": ["x86_64-pc-windows-msvc", "2f672c11688b2da2978d8cdad544ae6b8260e015a913f0890b57855da0d7a69d"],
};

export async function stagePython(platform: string, arch: string, directory: string, musl = false) {
	const target = targets[`${platform}-${arch}${musl ? "-musl" : ""}`];
	if (!target) throw Error(`Unsupported Python target ${platform}/${arch}`);
	const [triple, sha256] = target;
	const name = `cpython-${version}+${release}-${triple}-install_only_stripped.tar.gz`;
	const url = `https://github.com/astral-sh/python-build-standalone/releases/download/${release}/${name}`;
	const signal = AbortSignal.timeout(180_000);
	const response = await fetch(url, { signal });
	if (!response.ok) throw Error(`CPython download failed (HTTP ${response.status}): ${name}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw Error(`CPython digest mismatch: ${name}`);
	await unpackTarGzip(Readable.from([bytes]), directory, "python", signal);
	return { name, sha256, bytes };
}

export async function withPythonBundle<T>(
	platform: string,
	arch: string,
	musl: boolean,
	build: (plugin: BunPlugin) => Promise<T>,
): Promise<T> {
	const directory = await mkdtemp(join(tmpdir(), "xcsh-python-build-"));
	try {
		const { name, bytes, sha256 } = await stagePython(platform, arch, directory, musl);
		const archive = join(directory, name);
		await Bun.write(archive, bytes);
		const files = await pythonInventory(join(directory, "python"));
		return await build({
			name: "xcsh-python-bundle",
			setup(builder) {
				builder.onLoad({ filter: /[/\\]ipy[/\\]python-payload\.ts$/ }, () => ({
					loader: "ts",
					contents: `import archive from ${JSON.stringify(archive)} with {type: "file"};
						export const embeddedPythonPayload = () => ({archive, sha256: ${JSON.stringify(sha256)}, files: ${JSON.stringify(files)}});`,
				}));
			},
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [platform, arch, directory, libc] = process.argv.slice(2);
	if (!platform || !arch || !directory) throw Error("Expected platform, architecture, and staging directory");
	await mkdir(directory, { recursive: true });
	await stagePython(platform, arch, directory, libc === "musl");
}
