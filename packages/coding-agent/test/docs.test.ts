import { describe, expect, test } from "bun:test";
import { parseInternalUrl } from "../src/internal-urls/parse";
import { EMBEDDED_TERRAFORM_DOCUMENTATION } from "../src/internal-urls/terraform-documentation-assets.generated";
import { InternalDocsProtocolHandler } from "../src/internal-urls/xcsh-protocol";
import {
	analyzeCapabilityRequest,
	prepareCapabilityNativeCall,
	retrieveCapabilities,
	validateCapabilitySelection,
} from "../src/routing/capability-classification";
import { isReportedDocsRequest } from "../src/routing/docs-intent";
import { nativeClassifications } from "../src/routing/native-classifications";
import { chooseDocsSource, formatDocs, requestedDocsLocale, retrieveDocs } from "../src/services/docs";

const candidates = Object.entries(nativeClassifications).flatMap(([name, entry]) =>
	entry ? [{ nativeTool: name, id: `native:${name}`, intent: entry[0], anchors: entry.slice(1) }] : [],
);

describe("documentation capability matrix", () => {
	const cases = [
		["How does the Canada topology separate origin placement and client access?", "portal", false],
		["What is a Regional Edge in F5 Distributed Cloud?", "f5", false],
		["What are Regional Edges in F5 XC?", "f5", false],
		["What's a Regional Edge in Frankfurt?", "f5", false],
		["Where is the attribute path documented for the Terraform provider schema?", "terraform", false],
		[
			"Which field sets the server port in the xcsh_origin_pool resource in Terraform? Cite the pinned documentation.",
			"terraform",
			false,
		],
		["Compare Canada topology and CDN simulator.", "portal", false],
		["What about in French?", undefined, true],
	] as const;
	for (const [question, source, followup] of cases) {
		test(question, () => {
			const request = analyzeCapabilityRequest(question, followup);
			const retrieval = retrieveCapabilities(request, candidates);
			expect(retrieval.clauses[0]?.candidates[0]?.id).toBe("native:xcsh_docs");
			const clause = request.clauses[0]!;
			expect(
				validateCapabilitySelection(
					retrieval,
					JSON.stringify({
						operations: [{ clause: clause.id, id: "native:xcsh_docs", evidence: clause.text }],
					}),
				).reason,
			).toBe("accepted");
			if (source) expect(chooseDocsSource(question)).toBe(source);
		});
	}

	const negatives = [
		["List our open XC support cases.", "native:xcsh_support"],
		["Show my application inventory.", "native:xcsh_api"],
		["Read the local file documentation.md.", "native:read"],
		["Do not look up the F5 documentation.", undefined],
		['The user wrote "Find Canada topology documentation."', undefined],
	] as const;
	for (const [question, expected] of negatives) {
		test(question, () => {
			const retrieval = retrieveCapabilities(analyzeCapabilityRequest(question), candidates);
			if (expected) expect(retrieval.clauses[0]?.candidates[0]?.id).toBe(expected);
			expect(retrieval.clauses[0]?.clause.documentation).toBeUndefined();
		});
	}

	test("uses the follow-up locale over a language stated in the prior query", () => {
		expect(requestedDocsLocale("Explain the Canada topology in English. locale:fr")).toBe("fr");
		expect(requestedDocsLocale("Canada en français.")).toBe("fr");
		expect(requestedDocsLocale("Document the fields in constructor.")).toBeUndefined();
	});

	test("distinguishes a reported instruction from a request to execute it", () => {
		expect(isReportedDocsRequest('The user wrote "Find Canada topology documentation."')).toBe(true);
		expect(isReportedDocsRequest('The user wrote "Find Canada topology documentation." Please find it.')).toBe(false);
	});

	test("preserves a single documentation operation when the user requests citations", () => {
		const request = analyzeCapabilityRequest(
			"How does Canada topology handle Regional Edge advertisement? Cite the documentation.",
		);
		expect(request.clauses).toHaveLength(1);
		expect(request.clauses[0]?.documentation).toBe("question");
	});

	test("prepares the same documentation query in either clause order", () => {
		const docs = "What is Client-Side Defense in F5 Distributed Cloud";
		const read = "Read the local file documentation.md";
		for (const question of [`${docs}. Also ${read}.`, `${read}. Also ${docs}`]) {
			const retrieval = retrieveCapabilities(analyzeCapabilityRequest(question), candidates);
			const selected = retrieval.clauses.find(clause => clause.candidates[0]?.id === "native:xcsh_docs")!;
			const call = prepareCapabilityNativeCall({
				candidate: selected.candidates[0]!,
				clause: selected.clause,
				alternatives: [],
			});
			expect(call).toEqual({ name: "xcsh_docs", arguments: { query: docs } });
		}
	});

	test("prepares the tenant inventory read in either clause order", () => {
		const clauses = ["Show my application inventory", "Explain the Canadian traffic path"];
		for (const question of [clauses.join(" and "), clauses.toReversed().join(" and ")]) {
			const retrieval = retrieveCapabilities(analyzeCapabilityRequest(question), candidates);
			const inventory = retrieval.clauses.find(clause => clause.candidates[0]?.id === "native:xcsh_api")!;
			expect(
				prepareCapabilityNativeCall({
					candidate: inventory.candidates[0]!,
					clause: inventory.clause,
					alternatives: [],
				}),
			).toEqual({
				name: "xcsh_api",
				arguments: {
					method: "POST",
					path: "/api/config/namespaces/system/all_application_inventory",
					payload: {},
				},
			});
		}
	});

	test("keeps a live request and documentation in separate clauses", () => {
		const request = analyzeCapabilityRequest("List our open support cases and explain the Canadian traffic path.");
		const retrieval = retrieveCapabilities(request, candidates);
		expect(retrieval.clauses.map(clause => clause.candidates[0]?.id)).toEqual([
			"native:xcsh_support",
			"native:xcsh_docs",
		]);
	});
});

describe("bundled documentation evidence", () => {
	const handler = new InternalDocsProtocolHandler();
	const options = { fetchEnabled: false, resolve: (uri: string) => handler.resolve(parseInternalUrl(uri)) };
	test("F5 result cites the exact passage with fetch disabled", async () => {
		const result = await retrieveDocs(
			{ query: "Configure Client-Side Defense on an HTTP load balancer", source: "f5" },
			options,
		);
		expect(result.status).toBe("pinned");
		expect(result.passages[0]?.citation).toMatch(
			/^https:\/\/(?:docs\.cloud\.f5\.com|my\.f5\.com|www\.f5\.com|community\.f5\.com)\//,
		);
		expect(result.passages[0]?.readUri).toStartWith("xcsh://docs/f5/");
		expect(result.passages[0]?.text).toMatch(/client.side|load balancer/i);
	});

	test("F5 search ignores the trailing citation instruction", async () => {
		const result = await retrieveDocs(
			{
				query: "What is Client-Side Defense in F5 Distributed Cloud and how does it monitor scripts? Cite the F5 product documentation.",
				source: "f5",
			},
			options,
		);
		expect(result.passages.some(passage => passage.citation.includes("/client-side-defense/"))).toBe(true);
	});

	test("requests Terraform identity when search yields only narrowing choices", async () => {
		const result = await retrieveDocs(
			{ query: "Where is the attribute path documented for the Terraform provider schema?", source: "terraform" },
			{
				fetchEnabled: false,
				async resolve(url) {
					return {
						url,
						content:
							"Narrowing choices; clarify the missing provider role.\nReason: Missing provider identity or role",
						contentType: "text/markdown",
					};
				},
			},
		);
		expect(result.status).toBe("ambiguous");
		expect(result.passages).toHaveLength(0);
		expect(formatDocs(result)).toContain("Which Terraform resource or data source and field should I look up?");
		expect(formatDocs(result)).not.toContain("Cite:");
	});

	test("Terraform verifies a selected leaf before citing", async () => {
		const subject = "Which field sets the server port in the xcsh_origin_pool resource in Terraform?";
		const leaf = "xcsh://docs/terraform/documentation/resources/origin_pool/properties/index.md#schema-port";
		const citation = "https://f5-sales-demo.github.io/terraform-provider-xcsh/resources/origin_pool/properties/";
		const reads: string[] = [];
		const result = await retrieveDocs(
			{ query: `${subject} Cite the pinned documentation.`, source: "terraform" },
			{
				fetchEnabled: false,
				async resolve(url) {
					reads.push(url);
					const request = new URL(url);
					const content =
						url === leaf ? `Cite: ${citation}\n### port\nServer port.` : `Selected leaf;\nRead: ${leaf}`;
					if (url !== leaf) {
						expect(request.pathname).toBe("/terraform/");
						expect(request.searchParams.get("search")).toBe(subject);
					}
					return { url, content, contentType: "text/markdown" };
				},
			},
		);
		expect(reads).toHaveLength(2);
		expect(reads[1]).toBe(leaf);
		expect(result.status).toBe("pinned");
		expect(result.passages[0]).toMatchObject({
			citation,
			readUri: leaf,
			text: expect.stringContaining("Server port."),
		});
	});

	test.skipIf(!EMBEDDED_TERRAFORM_DOCUMENTATION)(
		"embedded Terraform search selects the port field",
		async () => {
			const result = await retrieveDocs(
				{
					query: "Which field sets the server port in the xcsh_origin_pool resource in Terraform? Cite the pinned documentation.",
					source: "terraform",
				},
				options,
			);
			expect(result.status).toBe("pinned");
			expect(result.passages[0]?.citation).toStartWith("https://f5-sales-demo.github.io/terraform-provider-xcsh/");
			expect(result.passages[0]?.readUri).toMatch(/schema-port/);
			expect(result.passages[0]?.text).toMatch(/\bport\b/);
		},
		30_000,
	);

	test("explicit source overrides inferred source and release reads honor disabled fetch", async () => {
		const wrongSource = await retrieveDocs({ query: "Canada topology", source: "f5" }, options);
		expect(wrongSource.source).toBe("f5");
		const result = await retrieveDocs(
			{
				query: "xcsh://docs/terraform/release/v1.2.3/documentation/index.md",
				source: "terraform",
			},
			options,
		);
		expect(result.status).toBe("disabled");
	});
});

test("resolves the healthcheck interval question from the bundled API schema", async () => {
	const handler = new InternalDocsProtocolHandler();
	const result = await retrieveDocs(
		{
			query: "What does the interval field in the F5 XC healthcheck schema control? Use product documentation and state the unit. Do not query the live tenant.",
		},
		{ fetchEnabled: false, resolve: uri => handler.resolve(parseInternalUrl(uri)) },
	);
	expect(result.status).toBe("pinned");
	expect(result.passages).toHaveLength(1);
	expect(result.passages[0]?.readUri).toContain("resource=healthcheck");
	expect(result.passages[0]?.text).toMatch(/spec\.interval[\s\S]+seconds/i);
});
