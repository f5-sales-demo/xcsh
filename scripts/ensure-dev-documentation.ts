import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createGunzip } from "node:zlib";

export interface DocumentationAssetPin {
 sha256: string;
 sizeBytes: number;
 gzipSha256: string;
 gzipSizeBytes: number;
}

function validatePin(pin: DocumentationAssetPin): void {
 if (![pin.sha256, pin.gzipSha256].every(value => /^[a-f0-9]{64}$/.test(value)) ||
  ![pin.sizeBytes, pin.gzipSizeBytes].every(value => Number.isSafeInteger(value) && value > 0 && value < 2 ** 31)) {
  throw new Error("Invalid development documentation asset pin");
 }
}
async function exists(file: string): Promise<boolean> {
 try { await stat(file); return true; }
 catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
async function verifyAsset(file: string, pin: DocumentationAssetPin): Promise<void> {
 if ((await stat(file)).size !== pin.gzipSizeBytes) throw new Error("Development documentation compressed size mismatch");
 const compressedHash = createHash("sha256");
 for await (const chunk of createReadStream(file)) compressedHash.update(chunk);
 if (compressedHash.digest("hex") !== pin.gzipSha256) throw new Error("Development documentation compressed digest mismatch");
 const source = createReadStream(file);
 const gunzip = createGunzip();
 // Forward source failures into the consumed stream; retain no decompressed copy.
 source.on("error", error => gunzip.destroy(error));
 source.pipe(gunzip);
 const expandedHash = createHash("sha256");
 let expandedSize = 0;
 try {
  for await (const chunk of gunzip) {
   expandedSize += chunk.length;
   if (expandedSize > pin.sizeBytes) throw new Error("Development documentation decompressed size exceeds pin");
   expandedHash.update(chunk);
  }
 } finally { source.destroy(); gunzip.destroy(); }
 if (expandedSize !== pin.sizeBytes || expandedHash.digest("hex") !== pin.sha256) {
  throw new Error("Development documentation decompressed identity mismatch");
 }
}

/** Verify original bytes before linking; a corrupt existing asset is never silently replaced. */
export async function ensureDocumentationAsset(
 target: string,
 pin: DocumentationAssetPin,
 cacheRoot: string,
 generate: () => Promise<void>,
): Promise<void> {
 validatePin(pin);
 if (await exists(target)) { await verifyAsset(target, pin); return; }
 const cached = path.join(cacheRoot, `${pin.gzipSha256}.gz`);
 if (await exists(cached)) {
  await verifyAsset(cached, pin);
  await mkdir(path.dirname(target), { recursive: true });
  try { await symlink(cached, target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await verifyAsset(target, pin);
  return;
 }
 await generate();
 await verifyAsset(target, pin);
 // Same-volume hard links avoid storing another corpus copy. Cross-volume
 // generation remains valid without creating a redundant cache copy.
 await mkdir(cacheRoot, { recursive: true });
 try { await link(target, cached); }
 catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EEXIST") await verifyAsset(cached, pin);
  else if (code !== "EXDEV") throw error;
 }
 if (await exists(cached)) {
  try {
   await writeFile(`${cached}.retention.json`, JSON.stringify({
    owner: "xcsh-source-documentation",
    purpose: "Verified shared compressed corpus for source development",
    releaseCondition: "Remove after no source or build references this digest and all readers have closed",
    sha256: pin.gzipSha256,
   }), { flag: "wx", mode: 0o600 });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
 }
}

export async function prepareDevelopmentDocumentation(
 root = path.resolve(import.meta.dir, ".."),
 cache = path.join(homedir(), ".cache/xcsh/documentation-embedded"),
): Promise<void> {
 const generated = path.join(root, "packages/coding-agent/src/internal-urls");
 const generate = async (command: string, useExisting = false): Promise<void> => {
  const child = Bun.spawn([process.execPath, "--cwd=packages/coding-agent", "run", command, ...(useExisting ? ["--use-existing"] : [])], {
   cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  if (await child.exited !== 0) throw new Error(`Development documentation preparation failed: ${command}`);
 };
 const general = JSON.parse(await readFile(path.join(root, "tools/documentation-release.json"), "utf8"));
 const terraform = JSON.parse(await readFile(path.join(root, "tools/terraform-documentation-release.json"), "utf8"));
 // Compiled builds reset their loaders after embedding. Regenerate through the
 // original corpus verifier before source imports can consume them again.
 let declaration = await readFile(path.join(generated, "documentation-assets.generated.ts"), "utf8");
 if (/export const EMBEDDED_DOCUMENTATION_ASSETS:\s*EmbeddedDocumentationAssets \| null = null;/.test(declaration)) {
  await generate("generate-documentation-index");
  declaration = await readFile(path.join(generated, "documentation-assets.generated.ts"), "utf8");
 }
 // Read literal compressed metadata without evaluating its unresolved file import.
 const gzipSha256 = /^\s*indexGzipSha256: "([a-f0-9]{64})",$/m.exec(declaration)?.[1];
 const gzipSizeBytes = Number(/^\s*indexGzipSizeBytes: ([0-9]+),$/m.exec(declaration)?.[1]);
 if (!gzipSha256) throw new Error("Development general documentation declaration has no reviewed compressed identity");
 const specs = [
  { name: "documentation-index.sqlite.gz", command: "generate-documentation-index",
   pin: { sha256: general.index.sha256, sizeBytes: general.index.size_bytes, gzipSha256, gzipSizeBytes } },
  { name: "terraform/terraform-documentation.sqlite.gz", command: "generate-terraform-documentation-index",
   pin: { sha256: terraform.index.sha256, sizeBytes: terraform.index.size_bytes,
    gzipSha256: terraform.index.gzip_sha256, gzipSizeBytes: terraform.index.gzip_size_bytes } },
 ];
 for (const spec of specs) {
  await ensureDocumentationAsset(path.join(generated, ".documentation-generated", spec.name), spec.pin, cache, () => generate(spec.command));
 }
 const terraformDeclaration = await readFile(path.join(generated, "terraform-documentation-assets.generated.ts"), "utf8");
 if (/export const EMBEDDED_TERRAFORM_DOCUMENTATION:\s*TerraformEmbeddedAssets \| null = null;/.test(terraformDeclaration)) {
  await generate("generate-terraform-documentation-index", true);
 }
}

if (import.meta.main) await prepareDevelopmentDocumentation();
