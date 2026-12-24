import { beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { prompt } from "@f5-sales-demo/pi-utils";
import Handlebars from "handlebars";
import { registerCodingAgentPromptHelpers } from "../src/config/prompt-templates";
import { buildSystemPrompt } from "../src/system-prompt";

const baseGitContext = {
	isRepo: true,
	currentBranch: "feature/tests",
	mainBranch: "main",
	status: "M packages/coding-agent/src/prompts/system/custom-system-prompt.md",
	commits: "abc123 Fix tests",
};

const systemPromptsDir = path.resolve(import.meta.dir, "../src/prompts/system");

const baseRenderContext: prompt.TemplateContext = {
	TASK_TOOL_NAME: "task",
	ARGUMENTS: "alpha beta",
	agent: "You are a delegated worker",
	agentsMdSearch: { files: [] },
	appendPrompt: "Appendix instructions",
	arguments: "alpha beta",
	base: "Base system prompt",
	content: "Rule content",
	context: "Background context",
	contextFile: "/tmp/context.md",
	contextFiles: [{ path: "/tmp/context/a.md", content: "Alpha context" }],
	customPrompt: "Custom prompt body",
	cwd: "/tmp/pi-issue-147",
	date: "2026-02-24",
	dateTime: "2026-02-24T12:00:00Z",
	editToolName: "edit",
	environment: [{ label: "OS", value: "Darwin" }],
	finalPlanFilePath: "local://PLAN_FINAL.md",
	git: baseGitContext,
	intentField: "_i",
	intentTracing: true,
	iterative: true,
	maxRetries: 3,
	modifiedFiles: ["packages/coding-agent/src/config/prompt-templates.ts"],
	name: "rs-no-unwrap",
	path: "packages/coding-agent/src/config/prompt-templates.ts",
	planContent: "1. Read code\n2. Add tests",
	planExists: true,
	planFilePath: "local://PLAN.md",
	readFiles: ["packages/coding-agent/src/prompts/system/custom-system-prompt.md"],
	repeatToolDescriptions: true,
	reentry: false,
	request: "Create an agent to review prompt templates",
	retryCount: 1,
	rules: [{ name: "rs-no-unwrap", description: "Avoid unwrap", globs: ["**/*.rs"] }],
	skills: [{ name: "system-prompts", description: "Prompt design skill" }],
	systemPromptCustomization: "System customization",
	toolInfo: [{ name: "read", label: "Read", description: "Reads files" }],
	tools: ["read", "grep", "find", "edit", "task", "web_search", "todo_write"],
	worktree: "/tmp/pi-issue-147",
	writeToolName: "write",
};

async function loadSystemPromptTemplates(): Promise<Map<string, string>> {
	const templates = new Map<string, string>();
	const glob = new Bun.Glob("*.md");

	for await (const fileName of glob.scan({ cwd: systemPromptsDir, onlyFiles: true })) {
		const templatePath = path.join(systemPromptsDir, fileName);
		templates.set(fileName, await Bun.file(templatePath).text());
	}

	return templates;
}

function countOccurrences(text: string, needle: string): number {
	if (!needle) return 0;
	return text.split(needle).length - 1;
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-system-prompt-"));
	try {
		await run(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("system Handlebars prompt templates", () => {
	beforeAll(() => {
		registerCodingAgentPromptHelpers();
	});

	test("sets English for assistant prose when no language is selected", async () => {
		await withTempDir(async cwd => {
			for (const loadingMode of ["eager", "progressive"] as const) {
				const rendered = await buildSystemPrompt({ loadingMode, cwd, contextFiles: [], skills: [], rules: [] });
				expect(rendered).toContain("English (en)");
				expect(rendered).toMatch(/(?:Write assistant prose in English|Use English \(en\) prose)/u);
			}
		});
	});

	test("custom-system-prompt renders without depending on coding-agent helpers", async () => {
		const templatePath = path.join(systemPromptsDir, "custom-system-prompt.md");
		const template = await Bun.file(templatePath).text();
		const rendered = prompt.render(template, { ...baseRenderContext });
		expect(rendered.length).toBeGreaterThan(0);
	});

	test("parses and compiles every system template", async () => {
		const templates = await loadSystemPromptTemplates();
		expect(templates.size).toBeGreaterThan(0);

		for (const [fileName, template] of templates) {
			expect(() => Handlebars.parse(template), `Failed parsing ${fileName}`).not.toThrow();
			expect(() => Handlebars.compile(template), `Failed compiling ${fileName}`).not.toThrow();
		}
	});

	test("custom-system-prompt renders project section for context and git combinations", async () => {
		const templatePath = path.join(systemPromptsDir, "custom-system-prompt.md");
		const template = await Bun.file(templatePath).text();

		const both = prompt.render(template, {
			...baseRenderContext,
			contextFiles: [{ path: "a.txt", content: "A" }],
			git: { ...baseGitContext, isRepo: true },
		});
		expect(both).toContain("<project>");
		expect(both).toContain("## Context");
		expect(both).toContain("## Version Control");

		const contextOnly = prompt.render(template, {
			...baseRenderContext,
			contextFiles: [{ path: "a.txt", content: "A" }],
			git: { isRepo: false },
		});
		expect(contextOnly).toContain("<project>");
		expect(contextOnly).toContain("## Context");
		expect(contextOnly).not.toContain("## Version Control");

		const gitOnly = prompt.render(template, {
			...baseRenderContext,
			contextFiles: [],
			git: {
				isRepo: true,
				currentBranch: "feature/tests",
				mainBranch: "main",
				status: "clean",
				commits: "abc123 test commit",
			},
		});
		expect(gitOnly).toContain("<project>");
		expect(gitOnly).not.toContain("## Context");
		expect(gitOnly).toContain("## Version Control");

		const neither = prompt.render(template, {
			...baseRenderContext,
			contextFiles: [],
			git: { isRepo: false },
		});
		expect(neither).not.toContain("<project>");
		expect(neither).not.toContain("## Context");
		expect(neither).not.toContain("## Version Control");
	});

	test("system-prompt conditionally renders inspect_image guidance", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();

		const baseTools = baseRenderContext.tools as string[];
		const withInspectImage = prompt.render(template, {
			...baseRenderContext,
			tools: [...baseTools, "inspect_image"],
		});
		expect(withInspectImage).toContain("### Image inspection");
		expect(withInspectImage).toContain("**MUST** use `inspect_image` over `read`");
		expect(withInspectImage).toContain("Write a specific `question` for `inspect_image`");
		expect(withInspectImage).toContain("Documentation images are the exception");
		expect(withInspectImage).toContain("exact `xcsh://documentation/` asset URI with `read`");

		const withoutInspectImage = prompt.render(template, {
			...baseRenderContext,
			tools: baseTools.filter((tool: string) => tool !== "inspect_image"),
		});
		expect(withoutInspectImage).not.toContain("### Image inspection");
	});

	test("system-prompt strengthens xcsh://about trigger for identity questions", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		expect(template).toContain("Internal xcsh documentation");
		expect(template).toContain("**MUST NOT** read unless the user asks about xcsh itself");
		expect(template).toContain("Identity, version, build fingerprint, architecture, self-improvement");
		expect(template).toContain("**MUST** read for any question about xcsh before exploring `~/.xcsh/`");
		expect(template).toContain("`~/.xcsh/`");
	});

	test("system-prompt sharpens self-awareness reflex and operator identity (issue #2305)", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		// new introspection routes are advertised in the internal-URL hints
		expect(template).toContain("`xcsh://changes`");
		expect(template).toContain("`xcsh://source`");
		// the reflex block exists and makes self-questions dynamic
		expect(template).toContain("<self-awareness>");
		expect(template).toContain("</self-awareness>");
		// offer-then-confirm behavior for self-test and filing
		expect(template).toContain("offer to exercise");
		expect(template).toContain("offer to file");
		// work-in-progress self-concept
		expect(template).toContain("work in progress");
		// operator identity + implementation-delegation boundary (SE identity is preserved elsewhere)
		expect(template).toContain("dedicated coding harness");
		// marketplace pointer
		expect(template).toContain("f5-sales-demo/marketplace");
	});

	test("system-prompt states the network-engineer identity and drives authority off repo class (issue #2429)", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();

		// Identity: tuned as a network-engineer assistant, explicitly not a coding assistant.
		expect(template).toContain("network-engineer assistant, not a coding assistant");

		// The fleet route is advertised, and NOT behind the "only when asked about xcsh" gate,
		// because it describes the current repository rather than xcsh itself.
		expect(template).toContain("`xcsh://fleet`");
		const fleetHint = template.split("\n").find(l => l.startsWith("- `xcsh://fleet`"));
		expect(fleetHint).toBeDefined();
		expect(fleetHint).toContain("MUST");

		// Delegation is decided by class, not by a hardcoded list of repository names.
		for (const className of ["content", "developer", "scaffolding"]) {
			expect(template).toContain(`**${className}**`);
		}
		// An unclassified repository must fail closed to the restrictive class.
		expect(template).toContain("treat as **developer**");

		// The capability surface is described as domains; the installed set stays dynamic so the
		// prompt cannot claim a plugin that is not present.
		expect(template).toContain("not an assumed set");
	});

	test("system-prompt routes product knowledge through offline documentation before disclosed live fallback", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		expect(template).toContain("# Product and ecosystem knowledge");
		expect(template).toContain("xcsh://documentation/?search=<query>");
		expect(template).toContain("read the exact");
		expect(template).toContain("`xcsh://documentation/<source>/<stable-path>/index.md#<anchor>` result");
		expect(template).toContain("stale, missing, or the QMD lookup fails");
		expect(template).toContain("disclose that condition before using the live");
		expect(template).toContain("https://f5-sales-demo.github.io/llms.txt");
		expect(template).toContain("conceptual, product, operational, or support questions about F5 Distributed Cloud");
		expect(template).toContain("fallback knowledge index");
		expect(template).toContain("https://f5-sales-demo.github.io/xcsh-action/llms.txt");
		expect(template).toContain("prefer\n`f5-sales-demo/xcsh-action`");
		expect(template).toContain("direct xcsh CLI shell commands");
		expect(template).toContain("## Routing discipline");
		expect(template).toContain("MUST NOT** use the live `llms.txt` hierarchy or web search");
		expect(template).toContain("API metadata routed through the deterministic internal preflight");
		expect(template).toContain("rule://llms-search");

		const rulePath = path.resolve(import.meta.dir, "../src/prompts/rules/llms-search.md");
		const ruleText = await Bun.file(rulePath).text();
		expect(ruleText).toContain("Follow `## Contents` links recursively");
		expect(ruleText).toContain("search `xcsh://documentation/?search=<query>` first");
		expect(ruleText).toContain("read its exact section-qualified follow-up URL");
		expect(ruleText).toContain("disclose why the pinned snapshot is stale, missing, or unavailable");
		expect(ruleText).toContain("Stop at the narrowest source that answers the question");
		expect(ruleText).toContain("Multi-site questions");
		expect(ruleText).toContain("xcsh-action");
		expect(ruleText).toContain("fall back to English and disclose that fallback");
		expect(ruleText).toContain("Web search re-entry");
		expect(ruleText).toContain("only when the user explicitly asks to see them");
		expect(ruleText).toContain("unique Markdown image references");
		expect(ruleText).toContain("one at a time in document order");
		expect(ruleText).toContain("caption and nearby prose");
		expect(ruleText).toContain("official Markdown caption verbatim");
		expect(ruleText).toContain("Do not announce or estimate the image count before all reads finish");
		expect(ruleText).toContain("reported image count matches");

		const displayMediaPath = path.resolve(import.meta.dir, "../src/prompts/tools/display-media.md");
		const displayMediaText = await Bun.file(displayMediaPath).text();
		expect(displayMediaText).toContain("`xcsh://documentation/<source>/<stable-path>/assets/<filename>`");
		expect(displayMediaText).toContain("use `read`");
		expect(displayMediaText).toContain("not timelines");
	});

	test("system-prompt requires the platform catalog before ambiguous cloud-provider routing (issues #3614, #3656)", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		const tierOne = template.indexOf("Tier 1 (FLAGSHIP DEFAULT)");
		const platformGate = template.indexOf("<platform-self-awareness>");
		const tierTwo = template.indexOf("Tier 2 (Declarative IaC)");

		expect(platformGate).toBeGreaterThan(tierOne);
		expect(platformGate).toBeLessThan(tierTwo);
		expect(template).toContain("`xcsh://api-catalog/?search=<domain>`");
		expect(template).toContain("before invoking");
		expect(template).toContain("any AWS, Azure, or GCP tool or skill");
		expect(template).toContain("Ambient cloud identities and credentials are not routing evidence");
		expect(template).toContain("explicitly names a third-party provider or service");
		expect(template).toContain("apply the platform self-awareness gate above before selecting tools or skills");
	});

	test("system-prompt and custom-system-prompt conditionally render knowledgeTopics when present", async () => {
		const sampleTopics = "Developer Tools: xcsh, xcsh GitHub Action; Product Features: WAF";

		for (const fileName of ["system-prompt.md", "custom-system-prompt.md"]) {
			const templatePath = path.join(systemPromptsDir, fileName);
			const template = await Bun.file(templatePath).text();

			const renderedWith = prompt.render(template, {
				...baseRenderContext,
				knowledgeTopics: sampleTopics,
			});
			expect(renderedWith).toContain("Available federated F5 XC documentation topics by category:");
			expect(renderedWith).toContain(sampleTopics);

			const renderedWithout = prompt.render(template, {
				...baseRenderContext,
				knowledgeTopics: undefined,
			});
			expect(renderedWithout).not.toContain("Available federated F5 XC documentation topics by category:");
		}
	});

	test("system-prompt carries epistemic-integrity clause against sycophantic reversal", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		expect(template).toContain("<epistemic-integrity>");
		expect(template).toContain("optimized for truth-seeking, not agreement");
		expect(template).toContain("Position reversal requires new information");
		expect(template).toContain("The operator is not the arbiter of facts");
		expect(template).toContain(
			"reverse a correct claim because the user restated their disagreement without new evidence",
		);
	});

	test("system-prompt carries epistemic-integrity voice stance and anti-repetition meta-line", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		expect(template).toContain("diplomatically honest rather than dishonestly diplomatic");
		expect(template).toContain("Epistemic cowardice");
		expect(template).toContain("fails the operator twice");
		expect(template).toContain("rule://epistemic-integrity");
	});

	test("buildSystemPrompt deduplicates always-apply rules already present in SYSTEM.md", async () => {
		const duplicateRule = ["Use static imports.", "", "Do not use dynamic loading."].join("\n");
		const distinctRule = "Validate inputs at boundaries.";

		await withTempDir(async dir => {
			const configDir = path.join(dir, ".agent");
			await fs.mkdir(configDir, { recursive: true });
			await fs.writeFile(
				path.join(configDir, "SYSTEM.md"),
				["Project instructions", "", duplicateRule, "", "Trailing note"].join("\n"),
			);

			const prompt = await buildSystemPrompt({
				cwd: dir,
				contextFiles: [],
				skills: [],
				rules: [],
				toolNames: ["read"],
				customPrompt: "Custom prompt body",
				alwaysApplyRules: [
					{ name: "no-dynamic-loading", content: duplicateRule, path: "/tmp/no-dynamic-loading.md" },
					{ name: "validate-boundaries", content: distinctRule, path: "/tmp/validate-boundaries.md" },
				],
			});

			expect(countOccurrences(prompt, "Use static imports.")).toBe(1);
			expect(countOccurrences(prompt, "Do not use dynamic loading.")).toBe(1);
			expect(countOccurrences(prompt, distinctRule)).toBe(1);
		});
	});

	test("buildSystemPrompt deduplicates always-apply rules already present in customPrompt", async () => {
		const duplicateRule = ["Keep functions small.", "", "Extract shared helpers on the second use."].join("\n");
		const distinctRule = "Surface failures explicitly to callers.";

		const prompt = await buildSystemPrompt({
			cwd: os.tmpdir(),
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: ["read"],
			customPrompt: ["Custom guidance", "", duplicateRule, "", "More custom guidance"].join("\n"),
			alwaysApplyRules: [
				{ name: "small-functions", content: duplicateRule, path: "/tmp/small-functions.md" },
				{ name: "truthful-failures", content: distinctRule, path: "/tmp/truthful-failures.md" },
			],
		});

		expect(countOccurrences(prompt, "Keep functions small.")).toBe(1);
		expect(countOccurrences(prompt, "Extract shared helpers on the second use.")).toBe(1);
		expect(countOccurrences(prompt, distinctRule)).toBe(1);
	});

	test("config-integrity rule file exists with correct frontmatter and body", async () => {
		const rulePath = path.resolve(import.meta.dir, "../../../.xcsh/rules/config-integrity.md");
		const raw = await Bun.file(rulePath).text();
		expect(raw.length).toBeGreaterThan(0);
		// Frontmatter block at the top, delimited by ---.
		const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
		expect(match).not.toBeNull();
		const [, frontmatter, body] = match!;
		expect(frontmatter).toContain(`condition: "."`);
		expect(frontmatter).toContain("tool:edit(");
		expect(frontmatter).toContain("**/*.tf");
		expect(frontmatter).toContain("**/*.yaml");
		expect(frontmatter).toContain("**/Makefile");
		expect(frontmatter).toContain("**/Dockerfile");
		expect(body).toContain("dependency-first");
	});

	test("system prompt no longer contains the <config-integrity> block", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		expect(template).not.toContain("<config-integrity>");
		expect(template).not.toContain("</config-integrity>");
	});

	test("system prompt reframes role around SE primary mission (P2)", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		expect(template).toContain("technical coworker for F5 Distributed Cloud sales engineers");
		expect(template).toContain("MEDDPICC qualification");
		expect(template).toContain("customer meeting preparation");
		expect(template).toContain("These are not separate roles");
	});

	test("system prompt frames authorized defensive security-demo work", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		expect(template).toContain("<security-context>");
		expect(template).toContain("AUTHORIZED, consented demonstrations");
		expect(template).toContain("legitimate DEFENSIVE security engineering");
		expect(template).toContain("never real victims or third-party targets");
	});

	test("progressive role preserves cloud and CRM operations with scoped attack restrictions", async () => {
		const rendered = await buildSystemPrompt({
			loadingMode: "progressive",
			cwd: os.tmpdir(),
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: ["bash"],
		});
		const role = rendered.match(/<role>([\s\S]*?)<\/role>/)?.[1] ?? "";
		expect(role).toContain("cloud-provider CLIs");
		expect(role).toContain("CRM");
		expect(role).toContain("installed plugins");
		expect(role).toContain("Attack simulation");
		expect(role).toContain("never attack third-party or production systems");
		expect(role).not.toContain("Never target third-party");
	});

	test("system prompt reframes behavior and stakes for SE risk (P4)", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		expect(template).toContain("presentation reflex");
		expect(template).toContain("Demos well ≠ Fits the requirement");
		expect(template).toContain("lost deal, damaged credibility");
		expect(template).toContain("You **MUST NOT** yield unverified product claims");
		// Infrastructure clause survives as secondary
		expect(template).toContain("deployment reflex");
		expect(template).toContain("misconfigurations → outages");
	});

	test("system prompt requires exact Terraform Registry lookup before external sources", async () => {
		const template = await Bun.file(path.join(systemPromptsDir, "system-prompt.md")).text();
		expect(template).toContain("xcsh://registry/provider/<namespace>/<type>");
		expect(template).toContain("xcsh://registry/module/<namespace>/<name>/<provider>");
		expect(template).toContain("Never guess a namespace, provider type, module provider, or version");
	});

	test("custom-system-prompt renders the F5 XC context block when context is present", async () => {
		const templatePath = path.join(systemPromptsDir, "custom-system-prompt.md");
		const template = await Bun.file(templatePath).text();
		const rendered = prompt.render(template, {
			...baseRenderContext,
			context: {
				tenant: "example-corp",
				namespace: "demo-app",
				credentialSource: "context",
				authStatus: "connected",
				apiUrl: "https://example-corp.console.ves.volterra.io",
			},
		});
		expect(rendered).toContain("## F5 XC Platform Context");
		expect(rendered).toContain("You are currently connected to F5 XC tenant: example-corp, namespace: demo-app.");
		expect(rendered).toContain("Credential source: context.");
		expect(rendered).toContain("Auth status: connected.");
		expect(rendered).toContain(
			"All F5 XC operations should target this tenant and namespace unless explicitly told otherwise.",
		);
		expect(rendered).toContain("Console URL: https://example-corp.console.ves.volterra.io.");
		expect(rendered).toContain("**MUST** use this URL as the base");
	});

	test("custom-system-prompt omits the F5 XC context block when context is absent", async () => {
		const templatePath = path.join(systemPromptsDir, "custom-system-prompt.md");
		const template = await Bun.file(templatePath).text();
		const rendered = prompt.render(template, { ...baseRenderContext, context: undefined });
		expect(rendered).not.toContain("## F5 XC Platform Context");
		expect(rendered).not.toContain("All F5 XC operations should target");
	});

	test("system-prompt renders the F5 XC context block when context is present", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		const rendered = prompt.render(template, {
			...baseRenderContext,
			context: {
				tenant: "example-corp",
				namespace: "demo-app",
				credentialSource: "context",
				authStatus: "connected",
				apiUrl: "https://example-corp.console.ves.volterra.io",
			},
		});
		expect(rendered).toContain("## F5 XC Platform Context");
		expect(rendered).toContain("You are currently connected to F5 XC tenant: example-corp, namespace: demo-app.");
		expect(rendered).toContain("Credential source: context.");
		expect(rendered).toContain("Auth status: connected.");
		expect(rendered).toContain(
			"All F5 XC operations should target this tenant and namespace unless explicitly told otherwise.",
		);
		expect(rendered).toContain("Console URL: https://example-corp.console.ves.volterra.io.");
		expect(rendered).toContain("**MUST** use this URL as the base");
	});

	test("system-prompt omits the F5 XC context block when context is absent", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		const rendered = prompt.render(template, { ...baseRenderContext, context: undefined });
		expect(rendered).not.toContain("## F5 XC Platform Context");
		expect(rendered).not.toContain("All F5 XC operations should target");
	});

	test("system-prompt omits console URL line when apiUrl is absent", async () => {
		const templatePath = path.join(systemPromptsDir, "system-prompt.md");
		const template = await Bun.file(templatePath).text();
		const rendered = prompt.render(template, {
			...baseRenderContext,
			context: {
				tenant: "example-corp",
				namespace: "demo-app",
				credentialSource: "context",
				authStatus: "connected",
			},
		});
		expect(rendered).toContain("## F5 XC Platform Context");
		expect(rendered).not.toContain("Console URL:");
	});

	test("context block renders for env-backed sessions (credentialSource='environment', no context name)", async () => {
		// Regression test for the overlooked env-only path. xcsh launched with XCSH_API_URL /
		// XCSH_API_TOKEN has isConfigured=true and a real tenant but activeContextName=null.
		// The Handlebars context doesn't carry activeContextName directly — only tenant/namespace/
		// credentialSource/authStatus — so rendering the template with credentialSource:"environment"
		// should still produce the anchor block. Verified for both templates.
		for (const fileName of ["system-prompt.md", "custom-system-prompt.md"]) {
			const templatePath = path.join(systemPromptsDir, fileName);
			const template = await Bun.file(templatePath).text();
			const rendered = prompt.render(template, {
				...baseRenderContext,
				context: {
					tenant: "example-corp",
					namespace: "demo-app",
					credentialSource: "environment",
					authStatus: "connected",
				},
			});
			expect(rendered).toContain("## F5 XC Platform Context");
			expect(rendered).toContain("You are currently connected to F5 XC tenant: example-corp, namespace: demo-app.");
			expect(rendered).toContain("Credential source: environment.");
			expect(rendered).toContain(
				"All F5 XC operations should target this tenant and namespace unless explicitly told otherwise.",
			);
		}
	});

	test("epistemic-integrity swaps sea-color example for SE-domain bot-defense example (P5)", async () => {
		const rulePath = path.resolve(import.meta.dir, "../src/prompts/rules/epistemic-integrity.md");
		const template = await Bun.file(rulePath).text();
		// New example content
		expect(template).toContain("bot defense is a separate SKU above the base WAAP tier");
		expect(template).toContain("that's a contract question — not a product question");
		// Old sea-color example removed
		expect(template).not.toContain("why is the sea green");
		expect(template).not.toContain("the sea is definitely green");
		// Other two examples preserved
		expect(template).toContain("pool's health check is probing the wrong layer");
		expect(template).toContain("race condition between two writers");
	});
});
