import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { type CanonicalTerraformIndex, isCanonicalTerraformIndex } from "../src/internal-urls/terraform-types";
import { requireVerifiedCorpusSources } from "./corpus-sources";

const OUTPUT_FILE = path.join(import.meta.dir, "..", "src", "internal-urls", "terraform-index.generated.ts");

const PROVIDER_REPOSITORY = "f5-sales-demo/terraform-provider-xcsh";
const PROVIDER_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface LoadedTerraformIndex {
	data: CanonicalTerraformIndex;
	providerCommit: string;
	providerTag: string;
}

export function exactProviderIndexUrl(providerCommit: string): string {
	if (!/^[0-9a-f]{40}$/.test(providerCommit)) {
		throw new Error(`TERRAFORM_PROVIDER_COMMIT must be a full lowercase Git SHA, got ${providerCommit}`);
	}
	return `https://raw.githubusercontent.com/${PROVIDER_REPOSITORY}/${providerCommit}/documentation/terraform-llms-index.json`;
}

function exactProviderIdentity(env: Record<string, string | undefined>): { commit: string; tag: string } {
	const tag = env.TERRAFORM_PROVIDER_TAG;
	const commit = env.TERRAFORM_PROVIDER_COMMIT;
	if (tag === undefined || commit === undefined) {
		throw new Error("TERRAFORM_PROVIDER_TAG and TERRAFORM_PROVIDER_COMMIT must be provided together");
	}
	if (!PROVIDER_TAG_PATTERN.test(tag)) {
		throw new Error(`TERRAFORM_PROVIDER_TAG must be vMAJOR.MINOR.PATCH, got ${tag}`);
	}
	if (!/^[0-9a-f]{40}$/.test(commit)) {
		throw new Error(`TERRAFORM_PROVIDER_COMMIT must be a full lowercase Git SHA, got ${commit}`);
	}
	return { commit, tag };
}

export async function loadTerraformIndex(
	env: Record<string, string | undefined> = process.env,
	fetcher: Fetcher = globalThis.fetch,
): Promise<LoadedTerraformIndex> {
	const { commit, tag } = exactProviderIdentity(env);
	const url = exactProviderIndexUrl(commit);
	console.log(`Fetching Terraform index from provider release ${tag} at ${commit}`);
	const headers: Record<string, string> = {};
	const token = env.GITHUB_TOKEN ?? env.GH_TOKEN;
	if (token) headers.Authorization = `token ${token}`;
	const response = await fetcher(url, { headers });
	if (!response.ok) {
		throw new Error(
			`Failed to fetch terraform-llms-index.json from provider release ${tag} at ${commit}: ${response.status} ${response.statusText}`,
		);
	}
	const data: unknown = await response.json();
	if (!isCanonicalTerraformIndex(data)) throw new Error("Unsupported canonical Terraform index");
	return { data, providerCommit: commit, providerTag: tag };
}

export function generateTypeScript(
	data: unknown,
	providerTag: string | undefined,
	providerCommit: string | undefined,
): string {
	if (!isCanonicalTerraformIndex(data)) throw new Error("Unsupported canonical Terraform index");
	// Embed deterministic navigation hints; full source documents remain at exact indexed URLs.
	const hints = {
		schema_version: 1,
		provider: data.provider,
		providerTag,
		providerCommit,
		pages: data.pages.map(page =>
			Object.fromEntries(
				[
					"id",
					"title",
					"summary",
					"category",
					"provider_name",
					"provider_type",
					"role",
					"source_url",
					"body_sha256",
				].map(key => [key, page[key as keyof typeof page]]),
			),
		),
	};
	const encoded = gzipSync(JSON.stringify(hints), { level: 9 }).toString("base64");
	return `// AUTO-GENERATED canonical Terraform navigation hints.\nimport { gunzipSync } from "node:zlib";\nimport type { CanonicalTerraformIndex } from "./terraform-types";\n\n// biome-ignore format: generated compressed navigation metadata\nconst payload = "${encoded}";\nexport const TERRAFORM_INDEX: CanonicalTerraformIndex = JSON.parse(gunzipSync(Buffer.from(payload, "base64")).toString("utf8"));\n`;
}

export async function formatTerraformIndex(outputFile: string): Promise<void> {
	const content = await fs.readFile(outputFile, "utf8");
	// Resolve formatting under the repository policy even when staging outside its file inventory.
	const virtualPath = path.resolve(import.meta.dir, "../src/internal-urls", path.basename(outputFile));
	const child = Bun.spawn(
		[
			process.execPath,
			"x",
			"--no-install",
			"--bun",
			"biome",
			"format",
			"--files-max-size=10000000",
			"--stdin-file-path",
			virtualPath,
		],
		{ cwd: path.resolve(import.meta.dir, ".."), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	child.stdin.write(content);
	child.stdin.end();
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0) throw new Error(`Terraform index formatting failed (${code}):\n${stderr}${stdout}`);
	await fs.writeFile(outputFile, stdout, "utf8");
}

async function main(): Promise<void> {
	const sources = await requireVerifiedCorpusSources();
	if (
		(process.env.TERRAFORM_PROVIDER_TAG && process.env.TERRAFORM_PROVIDER_TAG !== sources.provider.tag) ||
		(process.env.TERRAFORM_PROVIDER_COMMIT && process.env.TERRAFORM_PROVIDER_COMMIT !== sources.provider.commit)
	)
		throw new Error("stale explicit Terraform input");
	const loaded = await loadTerraformIndex({
		...process.env,
		TERRAFORM_PROVIDER_TAG: sources.provider.tag,
		TERRAFORM_PROVIDER_COMMIT: sources.provider.commit,
	});
	const output = generateTypeScript(loaded.data, loaded.providerTag, loaded.providerCommit);
	await fs.writeFile(OUTPUT_FILE, output, "utf-8");
	await formatTerraformIndex(OUTPUT_FILE);
	console.log(`Generated ${OUTPUT_FILE}`);
}

if (import.meta.main) await main();
