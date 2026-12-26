import { describe, expect, test } from "bun:test";
import { parseInternalUrl } from "../src/internal-urls/parse";
import { InternalDocsProtocolHandler } from "../src/internal-urls/xcsh-protocol";
import {
	analyzeCapabilityRequest,
	retrieveCapabilities,
	validateCapabilitySelection,
} from "../src/routing/capability-classification";
import { nativeClassifications } from "../src/routing/native-classifications";
import { chooseDocsSource, retrieveDocs } from "../src/services/docs";

const candidates = Object.entries(nativeClassifications).flatMap(([name, entry]) =>
	entry ? [{ nativeTool: name, id: `native:${name}`, intent: entry[0], anchors: entry.slice(1) }] : [],
);

describe("documentation capability matrix", () => {
	const cases = [
		["How does the Canada topology separate origin placement and client access?", "portal", false],
		["What is a Regional Edge in F5 Distributed Cloud?", "f5", false],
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
		["Show my application inventory.", "native:xcsh_console"],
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

	test("preserves a single documentation operation when the user requests citations", () => {
		const request = analyzeCapabilityRequest(
			"How does Canada topology handle Regional Edge advertisement? Cite the documentation.",
		);
		expect(request.clauses).toHaveLength(1);
		expect(request.clauses[0]?.documentation).toBe("question");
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

	test("Terraform reads the selected field before citing", async () => {
		const result = await retrieveDocs(
			{
				query: "Which field sets the server port in the xcsh_origin_pool resource in Terraform?",
				source: "terraform",
			},
			options,
		);
		expect(result.status).toBe("pinned");
		expect(result.passages[0]?.citation).toStartWith("https://f5-sales-demo.github.io/terraform-provider-xcsh/");
		expect(result.passages[0]?.readUri).toMatch(/schema-port/);
		expect(result.passages[0]?.text).toMatch(/\bport\b/);
	}, 30_000);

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
