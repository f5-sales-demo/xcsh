import { describe, expect, it } from "bun:test";
import path from "node:path";

const skillPath = path.resolve(import.meta.dir, "../../../.xcsh/skills/terraform-provider/SKILL.md");

describe("terraform-provider skill", () => {
	it("retains the F5 XC activation gate, minimum-settings policy, templates, and safe lifecycle", async () => {
		const skill = await Bun.file(skillPath).text();
		expect(skill).toContain("Activate ONLY when the user explicitly asks");
		expect(skill).toContain("MINIMUM-SETTINGS");
		expect(skill).toContain("http_loadbalancer:");
		expect(skill).toContain("terraform validate");
		expect(skill).toContain("NEVER run `terraform apply`");
	});

	it("adds exact Registry routes without guessed sources or versions", async () => {
		const skill = await Bun.file(skillPath).text();
		expect(skill).toContain("xcsh://registry/provider/<namespace>/<type>");
		expect(skill).toContain("xcsh://registry/module/<namespace>/<name>/<provider>");
		expect(skill).toContain("Never guess");
	});

	it("covers senior validation, outputs, modularity, testing, and troubleshooting", async () => {
		const skill = await Bun.file(skillPath).text();
		expect(skill).toContain("validation {");
		expect(skill).toContain("sensitive = true");
		expect(skill).toContain("variables.tf");
		expect(skill).toContain("outputs.tf");
		expect(skill).toContain("terraform test");
		expect(skill).toContain("*.tftest.hcl");
		expect(skill).toContain("Unsupported argument");
		expect(skill).toContain("State lock");
	});
});

describe("runtime Terraform version policy", () => {
	it("selects discovered exact pins, repairs locks and limits documentation supplements", async () => {
		const skill = await Bun.file(skillPath).text();
		expect(skill).toContain("xcsh://registry/provider/f5-sales-demo/xcsh?view=latest");
		expect(skill).toContain('version = "= <discovered-version>"');
		expect(skill).toContain("terraform init -upgrade");
		expect(skill).toContain("do not downgrade");
		expect(skill).toContain("immutable commit");
		expect(skill).toContain("xcsh://docs/terraform/release/");
		expect(skill).toContain("published binary");
	});
});

describe("progressive Terraform policy", () => {
	it("permits targeted release reads and runtime exact pins", async () => {
		const file = path.resolve(import.meta.dir, "../src/prompts/system/progressive-system-prompt.md");
		const content = await Bun.file(file).text();
		const guide = await Bun.file(
			path.resolve(import.meta.dir, "../src/prompts/internal-urls/terraform-workflow.md"),
		).text();
		expect(content).toContain("xcsh://docs/terraform/release/");
		expect(content).toContain("xcsh://terraform-workflow");
		expect(content).toContain("follow runtime preflight for validation");
		expect(guide).toContain("Pin required_providers to the runtime Terraform preflight version");
		expect(content).not.toContain("Keep provider-corpus retrieval offline");
		expect(content).not.toContain("Pin required_providers to the exact bundled provider version");
	});
});
