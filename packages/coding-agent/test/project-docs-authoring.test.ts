import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectDocsDraft } from "../src/project-docs/authoring";
import {
	classifiedProjectDocs,
	type DocsMethod,
	type ProjectDocsIntent,
	type ProjectDocsReference,
	projectDocsClarification,
	projectDocsIntent,
	projectDocsReadTools,
	selectProjectDocsPage,
} from "../src/routing/project-docs-intent";
import { PROJECT_DOCS_TOOL, ProjectDocsTool } from "../src/tools/xcsh-project-docs";
import holdout from "./fixtures/project-docs/holdout.json";

const projectDocsHoldout = holdout as Case[];

const guide = "---\ntitle: Deploy an HTTP load balancer\n---\n\n## Prerequisites\n\n## Deployment\n\n## Verification\n";
const page = "en/deploy-an-http-load-balancer.mdx";
const source = "https://docs.cloud.f5.com/docs-v2/multi-cloud-app-connect/how-to/app-networking/http-load-balancer";

async function inProject<T>(check: (cwd: string) => T | Promise<T>) {
	const cwd = mkdtempSync(join(tmpdir(), "xcsh-docs-authoring-test-"));
	try {
		return await check(cwd);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

describe("project documentation authoring", () => {
	test("the first inspect is read-only and the first apply adds a linked homepage", () =>
		inProject(cwd => {
			const intent = projectDocsIntent("create a documentation on how to deploy an HTTP load balancer");
			expect(intent.kind).toBe("create");
			const draft = new ProjectDocsDraft(
				cwd,
				{ kind: "create", platform: "F5 Distributed Cloud" },
				undefined,
				() => true,
			);
			const inspection = draft.inspect(page);
			expect(Bun.file(join(cwd, "docs/en/index.mdx")).size).toBe(0);
			const receipt = draft.apply(inspection.revision, guide, [source]);
			expect(receipt.files.map(file => file.path)).toEqual(["docs/en/index.mdx", `docs/${page}`]);
			expect(receipt.folders).toEqual(["docs", "docs/en"]);
			expect(readFileSync(join(cwd, "docs/en/index.mdx"), "utf8")).toContain("/en/deploy-an-http-load-balancer/");
			expect(readFileSync(join(cwd, "docs", page), "utf8")).toContain(source);
		}));

	test("an intervening edit rejects the apply and preserves the newer bytes", () =>
		inProject(cwd => {
			mkdirSync(join(cwd, "docs/en"), { recursive: true });
			writeFileSync(join(cwd, "docs", page), guide);
			const draft = new ProjectDocsDraft(
				cwd,
				{ kind: "edit", platform: "F5 Distributed Cloud", path: page },
				undefined,
				() => true,
			);
			const inspection = draft.inspect(page);
			writeFileSync(join(cwd, "docs", page), `${guide}Another editor\n`);
			expect(() => draft.apply(inspection.revision, `${guide}New text`, [source])).toThrow("changed");
			expect(readFileSync(join(cwd, "docs", page), "utf8")).toEndWith("Another editor\n");
		}));
});

type Case = [question: string, expected: ProjectDocsIntent["kind"], platform?: string, method?: DocsMethod];

const cases: Case[] = [
	["create a documentation on how to deploy an HTTP load balancer", "create", "F5 Distributed Cloud"],
	["Write a guide for DNS on F5 Distributed Cloud", "create", "F5 Distributed Cloud"],
	["Draft a runbook about TLS certificates", "create", "F5 Distributed Cloud"],
	["Could you write up a quick walkthrough about HTTP routing?", "create"],
	["Please make me a new guide to setting up the domain", "create"],
	["Let's generate a Markdown page about origin pools", "create"],
	["I want you to create a tutorial for onboarding", "create"],
	["Author a deployment guide for Azure using Terraform", "create", "Azure", "Terraform"],
	["Draft a guide to deploy an AWS ALB with Terraform", "create", "AWS", "Terraform"],
	["Write a walkthrough for Google Cloud using the console", "create", "Google Cloud", "Console"],
	["Create documentation for Azure using its REST API", "create", "Azure", "API"],
	["Put together a guide for Kubernetes with kubectl", "create", "Kubernetes", "CLI"],
	["Prepare a guide for Cloudflare", "create", "Cloudflare"],
	["Write a guide about BIG-IP health monitors", "create", "F5 BIG-IP"],
	["Write docs/en/http-load-balancer.mdx about HTTP routing", "create"],
	["Update docs/en/http-load-balancer.mdx", "edit"],
	["Please revise the guide's introduction", "edit"],
	["Could you edit the existing docs to add prerequisites?", "edit"],
	["Add a certificate section", "edit"],
	["Add verification steps", "edit"],
	["Rewrite the tutorial for Azure CLI", "edit", "Azure", "CLI"],
	["Expand the docs with a Google Cloud console example", "edit", "Google Cloud", "Console"],
	["Update the Markdown page with a Terraform example", "edit", "F5 Distributed Cloud", "Terraform"],
	["Show that in Terraform", "edit", "F5 Distributed Cloud", "Terraform"],
	["Open Docs", "preview"],
	["Close the Docs split", "preview"],
	["Show docs/en/http-load-balancer.mdx in the preview", "preview"],
	["Open \x60docs/en/http-load-balancer.mdx\x60 in Docs", "preview"],
	["Find the F5 guide for creating an HTTP load balancer", "lookup"],
	["How do I deploy an HTTP load balancer?", "lookup"],
	["What's in the docs about TLS?", "lookup"],
	["Explain Terraform load balancers", "lookup"],
	["Review the guide for missing prerequisites", "lookup"],
	["Write a guide in chat", "lookup"],
	["Draft a guide without saving it", "lookup"],
	["Read docs/en/http-load-balancer.mdx", "lookup"],
	["What would change if we edited the docs?", "lookup"],
	["Deploy an HTTP load balancer", "operation"],
	["Create an HTTP load balancer using the documentation", "operation"],
	["Apply the Terraform configuration", "operation"],
	["List my current load balancers", "operation"],
	["Delete the faulty origin pool", "operation"],
	["Remove the check from example-old.", "operation"],
	["Remove only that named test pool and use the delete tool's built-in absence verification.", "operation"],
	["Remove example-old.", "operation"],
	["Remove the old TLS example from the current page.", "edit"],
	["Remove the verification section from docs/en/http-load-balancer.mdx.", "edit"],
	["Create a guide and then deploy the load balancer", "clarify"],
	["Deploy the load balancer, then write a guide", "clarify"],
	["Draft a guide; run terraform apply", "clarify"],
	["Write a guide to deploy on AWS with Terraform or Console", "clarify"],
	["Create a guide and list my current load balancers", "clarify"],
	["We could use a guide for onboarding", "ambiguous"],
	["Could it be captured in project documentation?", "ambiguous"],
	["Hello, how is it going?", "other"],
	["Example prompt: create documentation for a load balancer", "other"],
	['Someone said: "write a guide for load balancers"', "other"],
	["\x60create a guide for configuring routes\x60", "other"],
	["Print the current date", "other"],
	["Fix the spelling in src/index.ts", "other"],
];

async function replay(
	cwd: string,
	[question, expected, platform, method]: Case,
	prior?: ProjectDocsReference,
	classified?: "create" | "edit",
) {
	const before = Bun.file(join(cwd, "docs", page));
	const original = (await before.exists()) ? await before.text() : undefined;
	const docsBefore = existsSync(join(cwd, "docs"));
	const intent = projectDocsIntent(question, prior, classified);
	expect(intent.kind).toBe(expected);
	if (intent.kind === "clarify") expect(intent.question).toContain("?");
	if (intent.kind !== "create" && intent.kind !== "edit") {
		expect(existsSync(join(cwd, "docs"))).toBe(docsBefore);
		if (original !== undefined) expect(await before.text()).toBe(original);
		return prior;
	}
	if (platform) expect(intent.platform).toBe(platform);
	if (method) expect(intent.method).toBe(method);
	const tools = [PROJECT_DOCS_TOOL, ...projectDocsReadTools(intent.platform)];
	expect(tools.includes("xcsh_docs")).toBe(intent.platform === "F5 Distributed Cloud");
	expect(tools).toContain("fetch");
	expect(tools).not.toContain("xcsh_api");
	const draft = new ProjectDocsDraft(cwd, intent, prior, () => true);
	const target = draft.list().target ?? (intent.kind === "create" && original === undefined ? page : undefined);
	if (!target || (intent.kind === "edit" && !draft.list().pages.includes(target))) {
		expect(intent.kind).toBe("edit");
		expect(existsSync(join(cwd, "docs"))).toBe(docsBefore);
		return prior;
	}
	const tool = new ProjectDocsTool(draft, () => {});
	const inspection = await tool.execute("inspect", { action: "inspect", path: target });
	expect(existsSync(join(cwd, "docs"))).toBe(docsBefore);
	const { revision, content } = JSON.parse(inspection.content[0]!.text);
	const result = await tool.execute("apply", {
		action: "apply",
		revision,
		content: intent.kind === "create" ? guide : `${content}\n## ${question.replace(/[.?]$/u, "")}\n`,
		sources: [source],
	});
	expect(result.details?.files.map(file => file.path)).toContain(`docs/${target}`);
	expect(await Bun.file(join(cwd, "docs", target)).text()).toContain(source);
	return result.details;
}

const create: Case = ["Write a guide about HTTP load balancing", "create"];
const edit: Case = ["Add prerequisites", "edit"];
const sourceLookup: Case = ["Find the product docs for origin pools", "lookup"];
const control: Case = ["Close Docs", "preview"];
const apply: Case = ["Deploy a new load balancer", "operation"];
const method: Case = ["Show that in Terraform", "edit", "F5 Distributed Cloud", "Terraform"];
const conversations: { turns: Case[]; switchAt?: number }[] = [
	{ turns: [create, edit] },
	{ turns: [create, ["Add a certificate section", "edit"], ["Add verification steps", "edit"]] },
	{ turns: [create, sourceLookup, edit] },
	{ turns: [create, method, ["Add a troubleshooting section", "edit", "F5 Distributed Cloud", "Terraform"]] },
	{
		turns: [
			["Write a guide for Azure", "create", "Azure"],
			["Add prerequisites", "edit", "Azure"],
		],
	},
	{
		turns: [
			["Write a guide for AWS", "create", "AWS"],
			["Add a Google Cloud version of the guide", "edit", "Google Cloud"],
		],
	},
	{ turns: [create, control, edit] },
	{ turns: [create, apply, edit] },
	{ turns: [create, ["Remove the check from example-old.", "operation"], edit] },
	{ turns: [sourceLookup, edit, create] },
	{ turns: [create, ["Review the introduction", "lookup"], ["Tighten the introduction", "edit"]] },
	{ turns: [create, edit], switchAt: 1 },
	{ turns: [create, control, edit, create], switchAt: 2 },
];

for (const [index, row] of cases.entries()) {
	test(`single turn ${index + 1} ${row[0]}`, () => inProject(cwd => replay(cwd, row)));
}

for (const [index, { turns, switchAt }] of conversations.entries()) {
	test(`conversation ${index + 1}`, () =>
		inProject(async first => {
			const second = join(first, "other-project");
			mkdirSync(second);
			let prior: ProjectDocsReference | undefined;
			let cwd = first;
			for (const [turn, row] of turns.entries()) {
				if (turn === switchAt) {
					cwd = second;
					prior = undefined;
				}
				prior = await replay(cwd, row, prior);
			}
		}));
}

for (const row of projectDocsHoldout) {
	test(`holdout ${row[0]}`, () => inProject(cwd => replay(cwd, row)));
}

test("the bounded classifier only supplies a parsed decision to ambiguous requests", () =>
	inProject(async cwd => {
		expect(classifiedProjectDocs('{"kind":"edit","path":"other.mdx"}')).toBeUndefined();
		expect(classifiedProjectDocs("create")).toBeUndefined();
		expect(classifiedProjectDocs('{"kind":"other"}')).toBeUndefined();
		await replay(
			cwd,
			["We could use a guide for onboarding", "create"],
			undefined,
			classifiedProjectDocs('{"kind":"create"}'),
		);
		await replay(cwd, ["Review the guide", "lookup"], undefined, "edit");
	}));

test("a clarification can bind the pending method or exact page", () => {
	const route = projectDocsIntent("Write a guide to deploy on AWS with Terraform or Console");
	if (route.kind !== "clarify" || !route.draft) throw new Error("Expected a deployment choice");
	expect(projectDocsClarification("Terraform", route.draft, "method")).toMatchObject({
		kind: "create",
		platform: "AWS",
		method: "Terraform",
	});
	expect(projectDocsClarification("create a guide about DNS", route.draft, "method")).toBeUndefined();
	expect(projectDocsClarification("docs/en/index.mdx", { kind: "edit", platform: "AWS" }, "path")).toMatchObject({
		path: "en/index.mdx",
		kind: "edit",
	});
});

test.skipIf(process.platform === "win32")("a symlink cannot redirect documentation writes outside the project", () =>
	inProject(cwd => {
		const external = join(cwd, "elsewhere");
		mkdirSync(external);
		symlinkSync(external, join(cwd, "docs"));
		const draft = new ProjectDocsDraft(
			cwd,
			{ kind: "create", platform: "F5 Distributed Cloud" },
			undefined,
			() => true,
		);
		expect(() => draft.inspect(page)).toThrow("real directory");
		expect(existsSync(join(external, "en"))).toBe(false);
	}),
);

test("an exact guide title takes precedence over an implicit previous page", () => {
	const deployment = "en/deployment.mdx";
	const onboarding = "en/onboarding-guide.mdx";
	const pages = [deployment, onboarding, "en/index.mdx"];
	const prior = { kind: "edit", platform: "F5 Distributed Cloud", path: deployment } as const;
	expect(selectProjectDocsPage(pages, prior, "Revise the onboarding guide")).toBe(onboarding);
	expect(selectProjectDocsPage(pages, prior, "Add a certificate section")).toBe(deployment);
	expect(
		selectProjectDocsPage([...pages, "fr/onboarding-guide.mdx"], prior, "Revise the onboarding guide"),
	).toBeUndefined();
});

test("a same-guide edit preserves the previous authored page", () => {
	const authored = "en/python-hello.mdx";
	const unrelated = "en/setup/guide.mdx";
	const pages = [authored, unrelated, "en/deployment.mdx"];
	const question = "Add a Verification section to that same guide explaining the expected console output.";
	const intent = projectDocsIntent(question, { path: authored, platform: "F5 Distributed Cloud", sources: [] });
	if (intent.kind !== "edit") throw new Error("Expected a Docs edit");
	expect(selectProjectDocsPage(pages, intent, question)).toBe(authored);
	expect(selectProjectDocsPage(pages, intent, "Add deployment notes to the same guide")).toBe(authored);
	expect(selectProjectDocsPage(pages, intent, "Add a Verification section to the guide")).toBe(authored);
	expect(selectProjectDocsPage([unrelated], { ...intent, path: undefined }, question)).toBeUndefined();
	expect(selectProjectDocsPage(pages, { ...intent, path: unrelated, explicitPath: true }, question)).toBe(unrelated);
});
