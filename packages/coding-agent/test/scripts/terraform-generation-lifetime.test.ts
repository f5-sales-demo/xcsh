import { afterEach, expect, test } from "bun:test";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { CorpusSource, CorpusSources } from "../../scripts/corpus-sources";
import {
	generateTerraformDocumentationIndex,
	publishTerraformGeneration,
	type TerraformGenerationOperations,
	TerraformPublicationRecoveryRequired,
} from "../../scripts/generate-terraform-documentation-index";
import { type TerraformPin, terraformHash } from "../../src/internal-urls/terraform-documentation";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const oldSqlite = Buffer.from("original fixture SQLite bytes");
const newSqlite = Buffer.from("new fixture SQLite bytes");
function index(bytes: Buffer) {
	const compressed = gzipSync(bytes, { level: 9 });
	compressed[9] = 255;
	return {
		compressed,
		pin: {
			sha256: terraformHash(bytes),
			size_bytes: bytes.length,
			gzip_sha256: terraformHash(compressed),
			gzip_size_bytes: compressed.length,
		},
	};
}
async function fixture(stage?: "download" | "verify" | "build" | "loader") {
	const root = await mkdtemp(path.join(tmpdir(), "terraform-generation-lifetime-"));
	roots.push(root);
	const generated = path.join(root, "generated");
	await mkdir(generated);
	const assets: Record<string, Buffer> = {};
	const current: TerraformPin = JSON.parse(
		await readFile(path.resolve(import.meta.dir, "../../../../tools/terraform-documentation-release.json"), "utf8"),
	);
	for (const name of Object.keys(current.assets)) assets[name] = Buffer.from(name);
	current.assets = Object.fromEntries(
		Object.entries(assets).map(([name, bytes]) => [name, { sha256: terraformHash(bytes), size_bytes: bytes.length }]),
	);
	current.receipt_sha256 = current.assets["publication.json"]!.sha256;
	current.document_count = 1;
	current.index = index(oldSqlite).pin;
	const paths = {
		generated,
		pinPath: path.join(root, "pin.json"),
		loader: path.join(root, "loader.ts"),
		updatePin: true,
	};
	const provider = path.join(root, "terraform-provider-pin.generated.ts");
	const gzipPath = path.join(generated, "terraform-documentation.sqlite.gz");
	await writeFile(paths.pinPath, JSON.stringify(current));
	await writeFile(paths.loader, "original loader");
	await writeFile(provider, "original provider pin");
	await writeFile(gzipPath, index(oldSqlite).compressed);
	const original = Object.fromEntries(
		await Promise.all(
			[paths.pinPath, paths.loader, provider, gzipPath].map(async p => [p, await readFile(p)] as const),
		),
	);
	const source: CorpusSource = {
		repository: current.source_repository,
		tag: current.release_tag,
		commit: current.source_commit,
		acceptance: "immutable",
		assets: current.assets,
	};
	const fresh = async (): Promise<CorpusSources> => ({
		general: source,
		provider: source,
		api: source,
		terraform: source,
	});
	let downloads = 0;
	const observed: { input?: string; output?: string; loader?: string } = {};
	const operations: TerraformGenerationOperations = {
		fresh,
		request: async url => {
			if (url.startsWith("https://api.github.com/"))
				return Response.json({
					tag_name: current.release_tag,
					draft: false,
					prerelease: false,
					immutable: true,
					assets: Object.entries(current.assets).map(([name, value]) => ({
						name,
						size: value.size_bytes,
						digest: `sha256:${value.sha256}`,
					})),
				});
			downloads++;
			if (stage === "download" && downloads === 2) return new Response("unavailable", { status: 500 });
			return new Response(assets[url.split("/").at(-1)!]);
		},
		verify: async input => {
			observed.input = input;
			if (stage === "verify") throw new Error("original verification failure");
			return [];
		},
		build: async (_documents, _pin, output) => {
			observed.output = output;
			await writeFile(output, newSqlite);
			if (stage === "build") throw new Error("original build failure");
		},
		writeLoader: async (output, pin) => {
			observed.loader = output;
			await writeFile(output, `new loader ${pin.index!.gzip_sha256}`);
			if (stage === "loader") throw new Error("original loader failure");
		},
	};
	return {
		root,
		paths,
		provider,
		gzipPath,
		original,
		current,
		operations,
		observed,
		assertOriginal: async () => {
			for (const [p, bytes] of Object.entries(original)) expect(await readFile(p)).toEqual(bytes);
		},
	};
}
for (const stage of ["download", "verify", "build", "loader"] as const) {
	test(`failed ${stage} refresh removes scratch and preserves original index, loaders and pin`, async () => {
		const f = await fixture(stage);
		await expect(generateTerraformDocumentationIndex(f.paths, f.operations)).rejects.toThrow();
		await f.assertOriginal();
		expect(await readdir(f.paths.generated)).toEqual(["terraform-documentation.sqlite.gz"]);
		if (f.observed.output)
			expect(
				await stat(path.dirname(f.observed.output)).then(
					() => true,
					() => false,
				),
			).toBe(false);
	});
}
test("successful generation retains only verified compressed output and removes owned downloads/SQLite", async () => {
	const f = await fixture();
	await generateTerraformDocumentationIndex(f.paths, f.operations);
	expect(await readFile(f.gzipPath)).toEqual(index(newSqlite).compressed);
	expect(JSON.parse(await readFile(f.paths.pinPath, "utf8")).index).toEqual(index(newSqlite).pin);
	expect(await readdir(f.paths.generated)).toEqual(["terraform-documentation.sqlite.gz"]);
	expect(f.observed.output).not.toBe(path.join(f.paths.generated, "terraform-documentation.sqlite"));
	expect(
		await stat(path.dirname(f.observed.output!)).then(
			() => true,
			() => false,
		),
	).toBe(false);
});
test("reviewed index mismatch leaves the verified current generation unchanged", async () => {
	const f = await fixture();
	await expect(generateTerraformDocumentationIndex({ ...f.paths, updatePin: false }, f.operations)).rejects.toThrow(
		"reviewed pin",
	);
	await f.assertOriginal();
	expect(await readdir(f.paths.generated)).toEqual(["terraform-documentation.sqlite.gz"]);
});
test("caller-owned input directory is preserved while build scratch is released", async () => {
	const f = await fixture("build");
	const input = path.join(f.root, "caller-owned-input");
	await mkdir(input);
	await writeFile(path.join(input, "retain"), "caller input");
	await expect(
		generateTerraformDocumentationIndex({ ...f.paths, inputDirectory: input }, f.operations),
	).rejects.toThrow();
	expect(await readFile(path.join(input, "retain"), "utf8")).toBe("caller input");
	await f.assertOriginal();
	expect(await readdir(f.paths.generated)).toEqual(["terraform-documentation.sqlite.gz"]);
});
test("an existing generation lock refuses without deleting another owner's lock or outputs", async () => {
	const f = await fixture();
	const lock = path.join(f.paths.generated, ".generation.lock");
	await writeFile(lock, "other generation owner");
	await expect(generateTerraformDocumentationIndex(f.paths, f.operations)).rejects.toThrow();
	expect(await readFile(lock, "utf8")).toBe("other generation owner");
	await f.assertOriginal();
});

test("a mid-publication failure restores all prior files and removes staged rollback links", async () => {
	const f = await fixture();
	let promotions = 0;
	await expect(
		publishTerraformGeneration(
			[
				{ path: f.gzipPath, bytes: index(newSqlite).compressed },
				{ path: f.paths.pinPath, bytes: Buffer.from("candidate pin") },
				{ path: f.paths.loader, bytes: Buffer.from("candidate loader") },
			],
			async (from, to) => {
				if (path.basename(String(from)) === "next" && ++promotions === 2)
					throw new Error("interrupted second promotion");
				await rename(from, to);
			},
		),
	).rejects.toThrow("interrupted second promotion");
	await f.assertOriginal();
	expect((await readdir(f.root)).some(name => name.startsWith(".terraform-publish-"))).toBe(false);
	expect(await readdir(f.paths.generated)).toEqual(["terraform-documentation.sqlite.gz"]);
});
test("rollback removes a newly created artifact when a later publication fails", async () => {
	const f = await fixture();
	const added = path.join(f.root, "new-artifact");
	await expect(
		publishTerraformGeneration(
			[
				{ path: added, bytes: Buffer.from("candidate") },
				{ path: f.paths.loader, bytes: Buffer.from("candidate loader") },
			],
			async (from, to) => {
				if (to === f.paths.loader) throw new Error("later promotion refused");
				await rename(from, to);
			},
		),
	).rejects.toThrow("later promotion refused");
	expect(
		await stat(added).then(
			() => true,
			() => false,
		),
	).toBe(false);
	await f.assertOriginal();
});
test("an unresolved publication rollback retains exact previous bytes and target attribution", async () => {
	const f = await fixture();
	const result = await publishTerraformGeneration(
		[
			{ path: f.gzipPath, bytes: index(newSqlite).compressed },
			{ path: f.paths.loader, bytes: Buffer.from("candidate loader") },
		],
		async (from, to) => {
			if (to === f.paths.loader || path.basename(String(from)) === "previous")
				throw new Error("publication or restoration refused");
			await rename(from, to);
		},
	).then(
		() => undefined,
		error => error,
	);
	expect(result).toBeInstanceOf(TerraformPublicationRecoveryRequired);
	for (const directory of result.directories) {
		const receipt = JSON.parse(await readFile(path.join(directory, "retention.json"), "utf8"));
		if (receipt.target === f.gzipPath)
			expect(await readFile(path.join(directory, "previous"))).toEqual(f.original[f.gzipPath]!);
	}
});
test("publication cleanup failure retains a recovery hold rather than reporting ordinary failure", async () => {
	const f = await fixture();
	const result = await publishTerraformGeneration(
		[{ path: f.gzipPath, bytes: index(newSqlite).compressed }],
		async (from, to) => {
			await rename(from, to);
			await chmod(path.dirname(String(from)), 0o500);
		},
	).then(
		() => undefined,
		error => error,
	);
	const directories = (await readdir(f.paths.generated)).filter(name => name.startsWith(".terraform-publish-"));
	try {
		expect(result).toBeInstanceOf(TerraformPublicationRecoveryRequired);
		expect(result.directories).toEqual(directories.map(name => path.join(f.paths.generated, name)));
		expect(await readFile(f.gzipPath)).toEqual(index(newSqlite).compressed);
	} finally {
		for (const directory of directories) await chmod(path.join(f.paths.generated, directory), 0o700);
	}
});
test("failed workspace cleanup preserves the original failure and recovery lock while closing its descriptor", async () => {
	const f = await fixture();
	const original = f.operations.build;
	f.operations.build = async (...args) => {
		await original(...args);
		await chmod(path.dirname(args[2]), 0o500);
		throw new Error("original build failure before cleanup");
	};
	const result = await generateTerraformDocumentationIndex(f.paths, f.operations).then(
		() => undefined,
		error => error,
	);
	const workspace = path.dirname(f.observed.output!);
	try {
		expect(result).toBeInstanceOf(AggregateError);
		expect(result.errors.some((error: Error) => error.message.includes("original build failure"))).toBe(true);
		expect(result.errors.some((error: NodeJS.ErrnoException) => error.code === "EACCES")).toBe(true);
		const lockPath = path.join(f.paths.generated, ".generation.lock");
		expect(JSON.parse(await readFile(lockPath, "utf8")).workspace).toBe(workspace);
		if (process.platform === "linux") {
			const targets = await Promise.all(
				(await readdir("/proc/self/fd")).map(fd => readlink(`/proc/self/fd/${fd}`).catch(() => "")),
			);
			expect(targets).not.toContain(lockPath);
		}
		await f.assertOriginal();
	} finally {
		await chmod(workspace, 0o700);
		await rm(workspace, { recursive: true, force: true });
	}
});
test("changed generation lock ownership refuses and preserves the foreign lock", async () => {
	const f = await fixture();
	const original = f.operations.build;
	const lockPath = path.join(f.paths.generated, ".generation.lock");
	f.operations.build = async (...args) => {
		await original(...args);
		await unlink(lockPath);
		await writeFile(lockPath, "foreign replacement owner");
	};
	await expect(generateTerraformDocumentationIndex(f.paths, f.operations)).rejects.toThrow("lock identity changed");
	expect(await readFile(lockPath, "utf8")).toBe("foreign replacement owner");
	await f.assertOriginal();
});

test("reset releases only the owned index, preserves the pin and other data, and performs no source lookup", async () => {
	const f = await fixture();
	await writeFile(path.join(f.paths.generated, "unrelated-evidence"), "retain");
	f.operations.fresh = async () => {
		throw new Error("reset must not fetch");
	};
	await generateTerraformDocumentationIndex({ ...f.paths, updatePin: false, reset: true }, f.operations);
	expect(await readdir(f.paths.generated)).toEqual(["unrelated-evidence"]);
	expect(await readFile(f.paths.loader, "utf8")).toContain("TerraformEmbeddedAssets | null = null");
	expect(await readFile(f.paths.pinPath)).toEqual(f.original[f.paths.pinPath]!);
	expect(await readFile(f.provider)).toEqual(f.original[f.provider]!);
});
test("reset refuses an unresolved original lock and preserves its generation", async () => {
	const f = await fixture();
	const lock = path.join(f.paths.generated, ".generation.lock");
	await writeFile(lock, "unresolved original generation");
	await expect(
		generateTerraformDocumentationIndex({ ...f.paths, updatePin: false, reset: true }, f.operations),
	).rejects.toThrow("owns its lock");
	expect(await readFile(lock, "utf8")).toBe("unresolved original generation");
	await f.assertOriginal();
});
