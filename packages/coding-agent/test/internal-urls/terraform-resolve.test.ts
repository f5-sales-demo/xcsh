import { describe, expect, it } from "bun:test";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { createTerraformResolver } from "../../src/internal-urls/terraform-resolve";
import type { CanonicalTerraformIndex } from "../../src/internal-urls/terraform-types";

const provider = "f5-sales-demo/terraform-provider-xcsh";
const source = "https://f5-sales-demo.github.io/terraform-provider-xcsh";
const index: CanonicalTerraformIndex = {
	schema_version: 1,
	provider,
	providerTag: "v3.73.0",
	providerCommit: "a".repeat(40),
	pages: [
		{
			id: "getting-started",
			title: "Getting Started",
			summary: "Install and configure the pinned provider.",
			category: "provider",
			provider_name: "xcsh",
			provider_type: "provider",
			role: "fundamentals",
			source_url: `${source}/`,
			body_sha256: "b".repeat(64),
		},
		{
			id: "app-firewall",
			title: "Application Firewall",
			summary: "Configure the firewall resource.",
			category: "security",
			provider_name: "app_firewall",
			provider_type: "resource",
			role: "reference",
			source_url: `${source}/resources/app_firewall/`,
			body_sha256: "c".repeat(64),
		},
	],
};

describe("createTerraformResolver", () => {
	it("resolves canonical fundamentals, category, and resource navigation", async () => {
		const resolver = createTerraformResolver(index);
		const root = await resolver.resolve(parseInternalUrl("xcsh://terraform/"));
		expect(root.content).toContain("Terraform documentation (v3.73.0)");
		expect(root.content).toContain(index.providerCommit!);
		expect(root.content).toContain("Getting Started");
		expect(root.content).not.toContain("Application Firewall");

		for (const route of ["security", "security/app_firewall"]) {
			const resource = await resolver.resolve(parseInternalUrl(`xcsh://terraform/${route}`));
			expect(resource.content).toContain("Application Firewall");
			expect(resource.content).toContain(`${source}/resources/app_firewall/`);
		}
		const missing = await resolver.resolve(parseInternalUrl("xcsh://terraform/missing"));
		expect(missing.content).toContain("No matching canonical documentation pages.");
	});

	it("reports an unavailable index explicitly", async () => {
		for (const input of [undefined, { ...index, pages: [] }]) {
			const resource = await createTerraformResolver(input).resolve(parseInternalUrl("xcsh://terraform/"));
			expect(resource.content).toContain("Terraform documentation index unavailable");
		}
	});
});
