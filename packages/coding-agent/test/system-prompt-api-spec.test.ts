import { beforeAll, describe, expect, it } from "bun:test";
import { registerCodingAgentPromptHelpers } from "../src/config/prompt-templates";
import { buildSystemPrompt } from "../src/system-prompt";

beforeAll(() => {
	registerCodingAgentPromptHelpers();
});

describe("system prompt xcsh identity", () => {
	it.each(["progressive", "eager"] as const)(
		"keeps hardware and profile guidance out of %s startup",
		async loadingMode => {
			const rendered = await buildSystemPrompt({
				cwd: "/tmp/xcsh-startup-test",
				tools: new Map(),
				loadingMode,
				contextFiles: [],
				skills: [],
			});
			expect(rendered).toContain("/tmp/xcsh-startup-test");
			expect(rendered).not.toContain("<workstation>");
			expect(rendered).not.toContain("## Person awareness");
			expect(rendered).not.toMatch(/xcsh: v\d+\.\d+\.\d+/);
		},
	);
});

describe("system prompt API spec integration", () => {
	it("includes xcsh://api-spec/ hint", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("xcsh://api-spec/");
	});

	it("renders api-spec hint without dynamic metadata", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).not.toContain("{{apiSpecDomainCount}}");
		expect(rendered).not.toContain("{{apiSpecVersion}}");
		expect(rendered).toContain("F5 XC API specifications");
	});

	it("limits API specification reads to the current task", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("Read `xcsh://api-spec/` only when the task requires it.");
		expect(rendered).toContain("Verify the exact API path and request schema");
	});

	it("includes xcsh://api-catalog/ hint", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("xcsh://api-catalog/");
	});

	it("includes workflow hint", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("xcsh://api-spec/workflows/");
	});

	it("includes error resolution hint", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("xcsh://api-spec/errors/");
	});

	it("includes glossary hint", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("xcsh://api-spec/glossary/");
	});

	it("routes network allowlist questions to the bounded embedded inventory", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("xcsh://api-spec/network-allowlist");
		expect(rendered).toContain("field=services.regional_edges");
	});

	it("contains schema-first generation rule", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("schema-first-generation");
		expect(rendered).toContain("in the F5 XC API specifications before drafting payloads");
	});

	it("routes API metadata through deterministic internal discovery before public docs", async () => {
		const rendered = await buildSystemPrompt({
			tools: new Map([["xcsh_docs", { label: "Documentation", description: "Retrieve cited documentation" }]]),
			loadingMode: "progressive",
		});
		const api = "Use deterministic internal discovery first for API metadata";
		const docs = "Use `xcsh_docs` for documentation questions.";
		expect(rendered).toContain("api-catalog-preflight");
		expect(rendered).toContain(api);
		expect(rendered).toContain(docs);
		expect(rendered.indexOf(api)).toBeLessThan(rendered.indexOf(docs));
		expect(rendered).toContain("Use f5 for general F5 product or support documentation");
	});

	it("scopes on-demand API spec reading to schema-first generation", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		const schemaFirst = rendered.match(/<schema-first-generation>([\s\S]*?)<\/schema-first-generation>/)?.[1];
		expect(schemaFirst).toContain("Read `xcsh://api-spec/` only when the task requires it.");
	});

	it("preserves portable CLI diagnostics guidance for cURL 8.7.1", async () => {
		const rendered = await buildSystemPrompt({ tools: new Map() });
		expect(rendered).toContain("CLI portability");
		expect(rendered).toContain("Check the installed version or help first");
		expect(rendered).toContain("With cURL 8.7.1, retry without `ssl_cipher` and report the diagnostic result");
	});
});
