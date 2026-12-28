import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { exactProviderIndexUrl, generateTypeScript, loadTerraformIndex } from "../../scripts/generate-terraform-index";

const PROVIDER_TAG = "v3.73.0";
const PROVIDER_COMMIT = "a".repeat(40);
const EXACT_URL = `https://raw.githubusercontent.com/f5-sales-demo/terraform-provider-xcsh/${PROVIDER_COMMIT}/documentation/terraform-llms-index.json`;

describe("Terraform index exact provider delivery", () => {
	it("keeps the reviewed bundled catalog during ordinary package preparation", async () => {
		const pkg = await Bun.file(path.resolve(import.meta.dir, "../../package.json")).json();
		expect(pkg.scripts.prepack).not.toContain("generate-terraform-index.ts");
	});
	it("loads the canonical index from the pinned provider commit", async () => {
		const requested: string[] = [];
		const document = { schema_version: 1 as const, provider: "f5-sales-demo/xcsh", pages: [] };
		const fetcher = async (input: string | URL | Request): Promise<Response> => {
			requested.push(String(input));
			return Response.json(document);
		};

		const loaded = await loadTerraformIndex(
			{ TERRAFORM_PROVIDER_COMMIT: PROVIDER_COMMIT, TERRAFORM_PROVIDER_TAG: PROVIDER_TAG },
			fetcher,
		);

		expect(requested).toEqual([EXACT_URL]);
		expect(loaded).toEqual({ data: document, providerCommit: PROVIDER_COMMIT, providerTag: PROVIDER_TAG });
	});

	it("fails when the exact provider release has no Terraform index", async () => {
		const fetcher = async (): Promise<Response> => new Response("not found", { status: 404 });

		await expect(
			loadTerraformIndex(
				{ TERRAFORM_PROVIDER_COMMIT: PROVIDER_COMMIT, TERRAFORM_PROVIDER_TAG: PROVIDER_TAG },
				fetcher,
			),
		).rejects.toThrow(
			`Failed to fetch terraform-llms-index.json from provider release v3.73.0 at ${PROVIDER_COMMIT}: 404`,
		);
	});

	it("rejects a mutable or malformed provider ref", async () => {
		expect(() => exactProviderIndexUrl("main")).toThrow("full lowercase Git SHA");
		expect(exactProviderIndexUrl(PROVIDER_COMMIT)).toBe(EXACT_URL);
		await expect(loadTerraformIndex({ TERRAFORM_PROVIDER_TAG: PROVIDER_TAG })).rejects.toThrow(
			"TERRAFORM_PROVIDER_TAG and TERRAFORM_PROVIDER_COMMIT must be provided together",
		);
	});

	it("rejects unpinned requests without fetching", async () => {
		await expect(
			loadTerraformIndex({}, async () => {
				throw new Error("Unexpected fetch");
			}),
		).rejects.toThrow("TERRAFORM_PROVIDER_TAG and TERRAFORM_PROVIDER_COMMIT must be provided together");
	});

	it("rejects legacy provider indexes on fetch and generation", async () => {
		const legacy = { version: "0.1.0", provider: { source: "f5-sales-demo/xcsh" }, categories: [], resources: [] };
		await expect(
			loadTerraformIndex(
				{ TERRAFORM_PROVIDER_COMMIT: PROVIDER_COMMIT, TERRAFORM_PROVIDER_TAG: PROVIDER_TAG },
				async () => Response.json(legacy),
			),
		).rejects.toThrow("Unsupported canonical Terraform index");
		expect(() => generateTypeScript(legacy, PROVIDER_TAG, PROVIDER_COMMIT)).toThrow(
			"Unsupported canonical Terraform index",
		);
	});
});
