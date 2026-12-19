import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
	documentationIndexCacheKey,
	stageDocumentationIndexes,
	verifyDocumentationIndexes,
} from "../../../../scripts/ci-documentation-index";
import {
	type DocumentationAssetPin,
	ensureDocumentationAsset,
	prepareDevelopmentDocumentation,
} from "../../../../scripts/ensure-dev-documentation";

const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
async function fixture(
	run: (root: string, pin: DocumentationAssetPin, gzip: ReturnType<typeof gzipSync>) => Promise<void>,
) {
	const root = await mkdtemp(path.join(tmpdir(), "xcsh-dev-documentation-"));
	const bytes = Buffer.from("SQLite format 3\0synthetic corpus");
	const gzip = gzipSync(bytes);
	const pin = { sha256: hash(bytes), sizeBytes: bytes.length, gzipSha256: hash(gzip), gzipSizeBytes: gzip.length };
	try {
		await run(root, pin, gzip);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

for (const name of ["general", "terraform"]) {
	test(`missing ${name} corpus is generated and verified before startup admission`, async () => {
		await fixture(async (root, pin, gzip) => {
			const target = path.join(root, name, "index.gz");
			let generated = 0;
			await ensureDocumentationAsset(target, pin, path.join(root, "cache"), async () => {
				generated++;
				await mkdir(path.dirname(target), { recursive: true });
				await writeFile(target, gzip);
			});
			expect(generated).toBe(1);
			expect(await readFile(target)).toEqual(gzip);
		});
	});
}
test("verified existing corpus is preserved without regenerating", async () => {
	await fixture(async (root, pin, gzip) => {
		const target = path.join(root, "index.gz");
		await writeFile(target, gzip);
		const before = await lstat(target);
		await ensureDocumentationAsset(target, pin, root, async () => {
			throw new Error("unexpected generation");
		});
		expect((await lstat(target)).ino).toBe(before.ino);
	});
});
test("a verified shared cache is linked without copying or generation", async () => {
	await fixture(async (root, pin, gzip) => {
		const cache = path.join(root, "cache");
		await mkdir(cache);
		const canonical = path.join(cache, `${pin.gzipSha256}.gz`);
		await writeFile(canonical, gzip);
		const target = path.join(root, "generated", "index.gz");
		await ensureDocumentationAsset(target, pin, cache, async () => {
			throw new Error("unexpected generation");
		});
		expect((await lstat(target)).isSymbolicLink()).toBe(true);
		expect(await readFile(target)).toEqual(gzip);
	});
});
test("corrupt existing gzip refuses admission and preserves original failure evidence", async () => {
	await fixture(async (root, pin) => {
		const target = path.join(root, "index.gz");
		await writeFile(target, "corrupt");
		await expect(
			ensureDocumentationAsset(target, pin, root, async () => {
				throw new Error("unexpected generation");
			}),
		).rejects.toThrow("compressed");
		expect(await readFile(target, "utf8")).toBe("corrupt");
	});
});
test("a wrong decompressed identity is rejected even with matching compressed bytes", async () => {
	await fixture(async (root, pin, gzip) => {
		const target = path.join(root, "index.gz");
		await writeFile(target, gzip);
		await expect(
			ensureDocumentationAsset(target, { ...pin, sha256: "0".repeat(64) }, root, async () => {}),
		).rejects.toThrow("decompressed");
	});
});
test("a malformed cache is rejected before linking or generation", async () => {
	await fixture(async (root, pin) => {
		const cache = path.join(root, "cache");
		await mkdir(cache);
		await writeFile(path.join(cache, `${pin.gzipSha256}.gz`), "corrupt");
		const target = path.join(root, "index.gz");
		await expect(ensureDocumentationAsset(target, pin, cache, async () => {})).rejects.toThrow("compressed");
		expect(await Bun.file(target).exists()).toBe(false);
	});
});
test("generation failure blocks admission without manufacturing corpus bytes", async () => {
	await fixture(async (root, pin) => {
		const target = path.join(root, "index.gz");
		await expect(
			ensureDocumentationAsset(target, pin, root, async () => {
				throw new Error("generator unavailable");
			}),
		).rejects.toThrow("generator unavailable");
		expect(await Bun.file(target).exists()).toBe(false);
	});
});
test("a generator producing wrong bytes cannot admit startup", async () => {
	await fixture(async (root, pin) => {
		const target = path.join(root, "index.gz");
		await expect(
			ensureDocumentationAsset(target, pin, root, async () => {
				await writeFile(target, "wrong");
			}),
		).rejects.toThrow("compressed");
	});
});

for (const { reset, runnerOwned } of [
	{ reset: false, runnerOwned: false },
	{ reset: true, runnerOwned: false },
	{ reset: false, runnerOwned: true },
]) {
	test(`source entrypoint prepares both corpora and resolves imports after compiled reset=${reset}, runner cache=${runnerOwned}`, async () => {
		await fixture(async (root, pin, gzip) => {
			const internal = path.join(root, "packages/coding-agent/src/internal-urls");
			const generated = path.join(internal, ".documentation-generated");
			const scripts = path.join(root, "packages/coding-agent/scripts");
			const tools = path.join(root, "tools");
			const cache = path.join(root, "shared-cache");
			await Promise.all([
				mkdir(internal, { recursive: true }),
				mkdir(scripts, { recursive: true }),
				mkdir(tools),
				mkdir(cache),
			]);
			await writeFile(path.join(cache, `${pin.gzipSha256}.gz`), gzip);
			const obsolete = `${"a".repeat(64)}.gz`;
			if (runnerOwned) {
				await writeFile(path.join(cache, obsolete), gzip);
				await writeFile(path.join(cache, `${obsolete}.retention.json`), "{}");
				await writeFile(path.join(cache, "unrelated"), "preserve");
			}
			const generalLoader = `import indexGzipPath from "./.documentation-generated/documentation-index.sqlite.gz" with { type: "file" };\nexport const EMBEDDED_DOCUMENTATION_ASSETS = {\nindexGzipSha256: "${pin.gzipSha256}",\nindexGzipSizeBytes: ${pin.gzipSizeBytes},\nindexGzipPath,\n};\n`;
			const terraformLoader =
				'import indexGzipPath from "./.documentation-generated/terraform/terraform-documentation.sqlite.gz" with { type: "file" };\nexport const EMBEDDED_TERRAFORM_DOCUMENTATION = { indexGzipPath };\n';
			await writeFile(
				path.join(tools, "documentation-release.json"),
				JSON.stringify({ index: { sha256: pin.sha256, size_bytes: pin.sizeBytes } }),
			);
			await writeFile(
				path.join(tools, "terraform-documentation-release.json"),
				JSON.stringify({
					index: {
						sha256: pin.sha256,
						size_bytes: pin.sizeBytes,
						gzip_sha256: pin.gzipSha256,
						gzip_size_bytes: pin.gzipSizeBytes,
					},
				}),
			);
			await writeFile(
				path.join(internal, "documentation-assets.generated.ts"),
				reset
					? "export const EMBEDDED_DOCUMENTATION_ASSETS: EmbeddedDocumentationAssets | null = null;\n"
					: generalLoader,
			);
			await writeFile(
				path.join(internal, "terraform-documentation-assets.generated.ts"),
				reset
					? "export const EMBEDDED_TERRAFORM_DOCUMENTATION: TerraformEmbeddedAssets | null = null;\n"
					: terraformLoader,
			);
			const commands: Record<string, string> = {};
			for (const [name, loaderName, loader] of [
				["generate-documentation-index", "documentation-assets.generated.ts", generalLoader],
				["generate-terraform-documentation-index", "terraform-documentation-assets.generated.ts", terraformLoader],
			]) {
				const generator = path.join(scripts, `${name}.ts`);
				const asset = path.join(
					generated,
					name.includes("terraform")
						? "terraform/terraform-documentation.sqlite.gz"
						: "documentation-index.sqlite.gz",
				);
				await writeFile(
					generator,
					`import { mkdir, writeFile } from "node:fs/promises";\nawait mkdir(${JSON.stringify(path.dirname(asset))}, { recursive: true });\nawait writeFile(${JSON.stringify(asset)}, Buffer.from(${JSON.stringify(gzip.toString("base64"))}, "base64"));\nawait writeFile(${JSON.stringify(path.join(internal, loaderName))}, ${JSON.stringify(loader)});\n`,
				);
				commands[name] = `bun scripts/${name}.ts`;
			}
			await writeFile(path.join(root, "packages/coding-agent/package.json"), JSON.stringify({ scripts: commands }));
			const beforePath = process.env.PATH;
			process.env.PATH = `${path.dirname(process.execPath)}:${beforePath ?? ""}`;
			try {
				await prepareDevelopmentDocumentation(root, cache, { runnerOwned });
			} finally {
				if (beforePath === undefined) delete process.env.PATH;
				else process.env.PATH = beforePath;
			}
			const child = Bun.spawn(
				[
					process.execPath,
					"--eval",
					`await import(${JSON.stringify(path.join(internal, "documentation-assets.generated.ts"))}); await import(${JSON.stringify(path.join(internal, "terraform-documentation-assets.generated.ts"))});`,
				],
				{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
			);
			const [code, error] = await Promise.all([
				child.exited,
				new Response(child.stderr).text(),
				new Response(child.stdout).text(),
			]);
			expect({ code, error }).toEqual({ code: 0, error: "" });
			expect(await readFile(path.join(generated, "documentation-index.sqlite.gz"))).toEqual(gzip);
			expect(await readFile(path.join(generated, "terraform/terraform-documentation.sqlite.gz"))).toEqual(gzip);
			if (!reset && !runnerOwned) {
				const staging = path.join(root, "actions-cache");
				expect(await documentationIndexCacheKey(root)).toBe(
					"xcsh-documentation-index-v1-" + pin.gzipSha256 + "-" + pin.gzipSha256,
				);
				await expect(verifyDocumentationIndexes(root, staging)).rejects.toThrow();
				await stageDocumentationIndexes(root, staging);
				await verifyDocumentationIndexes(root, staging);
				const terraform = path.join(staging, "terraform-documentation.sqlite.gz");
				const corrupt = Buffer.from(gzip);
				corrupt[0] ^= 1;
				await writeFile(terraform, corrupt);
				await expect(verifyDocumentationIndexes(root, staging)).rejects.toThrow("compressed digest mismatch");
				await rm(staging, { recursive: true });
				await stageDocumentationIndexes(root, staging);
			}
			if (runnerOwned) {
				const canonical = await lstat(path.join(cache, `${pin.gzipSha256}.gz`));
				expect((await lstat(path.join(generated, "documentation-index.sqlite.gz"))).ino).toBe(canonical.ino);
				expect((await lstat(path.join(generated, "terraform/terraform-documentation.sqlite.gz"))).ino).toBe(
					canonical.ino,
				);
				expect(await Bun.file(path.join(cache, obsolete)).exists()).toBe(false);
				expect(await Bun.file(path.join(cache, `${obsolete}.retention.json`)).exists()).toBe(false);
				expect(await Bun.file(path.join(cache, "unrelated")).text()).toBe("preserve");
			}
		});
	});
}
