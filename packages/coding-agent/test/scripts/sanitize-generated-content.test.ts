import { describe, expect, it } from "bun:test";
import {
	countAcmePlaceholderOccurrences,
	sanitizeAcmePlaceholders,
	sanitizeAzureSubscriptionIds,
	sanitizeIdentityExamples,
	sanitizePublicIpv4Examples,
	sanitizeSyntheticNamespaceExamples,
	serializeGeneratedValue,
} from "../../scripts/sanitize-generated-content";

describe("generated-content sanitization", () => {
	it("does not retain a retired environment rewrite path", async () => {
		const sanitizerSource = await Bun.file(
			new URL("../../scripts/sanitize-generated-content.ts", import.meta.url),
		).text();
		const generatorSource = await Bun.file(
			new URL("../../scripts/generate-api-spec-index.ts", import.meta.url),
		).text();
		const retiredRewrite = ["sanitize", "Legacy", "Environment", "Names"].join("");

		expect(sanitizerSource).not.toContain(`function ${retiredRewrite}`);
		expect(generatorSource).not.toContain(retiredRewrite);
	});

	it("publishes only the XCSH environment contract in generated API catalogs", async () => {
		const retiredPrefix = ["F5", "XC_"].join("");
		const generatedFiles = [
			"../../src/internal-urls/api-catalog-index.generated.ts",
			"../../src/internal-urls/api-spec-index.generated.ts",
			"../../src/internal-urls/api-catalog-qmd-index.generated.ts",
		];

		for (const relativePath of generatedFiles) {
			const contents = await Bun.file(new URL(relativePath, import.meta.url)).text();
			expect(contents).not.toContain(retiredPrefix);
		}
	});

	it("serializes generated data with compact structural line boundaries", () => {
		const value = { first: "one", nested: { second: "two" }, list: ["three", "four"] };
		const serialized = serializeGeneratedValue(value);

		expect(JSON.parse(serialized)).toEqual(value);
		expect(serialized).toBe(
			'{\n"first": "one",\n"nested": {\n"second": "two"\n},\n"list": [\n"three",\n"four"\n]\n}',
		);
		expect(serialized.split("\n").every(line => !line.startsWith("\t"))).toBeTrue();
	});

	it("separates the next generated token from credential-related prose", () => {
		const value = {
			description: "Objects excluded from the API Inventory.",
			ordinaryResourceIdentifier: { enabled: true },
		};
		const serialized = serializeGeneratedValue(value);

		expect(JSON.parse(serialized)).toEqual(value);
		expect(serialized.split("\n")[2]).toBe('      "ordinaryResourceIdentifier": {');
	});

	it("replaces ACME placeholder identities with the Example pattern", () => {
		const source = "tenant=ACME company=Acme hostname=acme.internal";

		expect(countAcmePlaceholderOccurrences(source)).toBe(3);
		expect(sanitizeAcmePlaceholders(source)).toBe("tenant=Example company=Example hostname=example.internal");
	});

	it("preserves registered RFC 8555 terminology", () => {
		const source = [
			"Automated Certificate Management Environment (ACME)",
			"RFC 8555 (ACME)",
			"ACME (RFC 8555)",
			"ACME protocol",
			"ACME service",
			"ACME challenge",
			"ACME Issuers",
			'"/web/workspaces/certificate_management/acme_issuer"',
			"_acme-challenge",
		].join("\n");

		expect(countAcmePlaceholderOccurrences(source)).toBe(0);
		expect(sanitizeAcmePlaceholders(source)).toBe(source);
	});

	it("preserves the upstream ACME issuer endpoint and its service identifier", async () => {
		const registry = await Bun.file(
			new URL("../../src/backup/upstream-endpoints.generated.json", import.meta.url),
		).json();
		const source = JSON.stringify({ acme_issuer: registry.resources.acme_issuer });
		expect(countAcmePlaceholderOccurrences(source)).toBe(0);
		expect(sanitizeAcmePlaceholders(source)).toBe(source);
		expect(countAcmePlaceholderOccurrences(source + "\nACME tenant")).toBe(1);
	});

	it("preserves exact ACME issuer identifiers in generated inventory without preserving placeholders", () => {
		const inventory = JSON.stringify({ segment: "acme-issuers", kinds: ["acme_issuer"] });
		const source = inventory + "\nACME tenant Acme Corporation acme.internal";
		expect(countAcmePlaceholderOccurrences(source)).toBe(3);
		expect(sanitizeAcmePlaceholders(source)).toBe(
			inventory + "\nExample tenant Example Corporation example.internal",
		);
	});

	it("counts placeholders without counting RFC 8555 terms in the same document", () => {
		const source = ["ACME tenant", "ACME account", "_acme-challenge", "RFC 8555 (ACME)"].join("\n");

		expect(countAcmePlaceholderOccurrences(source)).toBe(1);
	});

	it("counts a placeholder after a large run of RFC DNS-01 labels", () => {
		const source = `${"_acme-challenge\n".repeat(250_000)}ACME tenant`;

		expect(countAcmePlaceholderOccurrences(source)).toBe(1);
	});

	it("replaces the scanner-sensitive namespace example deterministically", () => {
		const source = 'When namespace = \\"system\\", all alerts for the tenant will be returned.';

		expect(sanitizeSyntheticNamespaceExamples(source)).toBe(
			"When namespace = demo-app, all alerts for the tenant will be returned.",
		);
	});

	it("replaces generated identity examples with repository-approved synthetic forms", () => {
		const source = [
			JSON.stringify({ [["name", "space"].join("")]: ["ns", "1"].join("") }),
			JSON.stringify({ [["ten", "ant"].join("")]: ["customer", "tenant"].join("-") }),
			JSON.stringify({ [["first", "name"].join("_")]: ["Pri", "vate"].join("") }),
			JSON.stringify({ [["last", "name"].join("_")]: ["Per", "son"].join("") }),
		].join("\n");

		expect(sanitizeIdentityExamples(source)).toBe(
			[
				'{"namespace":"demo-app"}',
				'{"tenant":"example-corp"}',
				'{"first_name":"<given-name>"}',
				'{"last_name":"<surname-initial>"}',
			].join("\n"),
		);
	});

	it("preserves identity sentinels and configured namespace sources", () => {
		const source = [
			'{"namespace": "*"}',
			'{"namespace": "$XCSH_NAMESPACE"}',
			'{"namespace": "system"}',
			'{"tenant": "example-corp"}',
		].join("\n");

		expect(sanitizeIdentityExamples(source)).toBe(source);
	});

	it("replaces Azure subscription identifiers with the documented placeholder", () => {
		const live = ["12345678", "1234", "1234", "1234", "123456789abc"].join("-");
		const placeholder = "<subscription-id>";
		const source = [
			`subscription_id = "${live}"`,
			`az account set --subscription ${live}`,
			`subscription_id_1 = "${live}"`,
			`azure_subscription_id_default: "${live}"`,
			`scope=subscriptions/${live}/resourceGroups/example`,
			`scope=/subscriptions/${live}/resourceGroups/example`,
		].join("\n");

		const sanitized = sanitizeAzureSubscriptionIds(source);
		expect(sanitized).not.toContain(live);
		expect(sanitized.match(new RegExp(placeholder, "g"))).toHaveLength(6);

		const payload = Buffer.from(JSON.stringify({ entitlement_subscription_id: live }), "utf8").toString("hex");
		const suffix = "a".repeat(64);
		const encoded = sanitizeAzureSubscriptionIds(`${payload}:${suffix}`);
		const [sanitizedPayload, sanitizedSuffix] = encoded.split(":");
		expect(sanitizedSuffix).toBe(suffix);
		expect(JSON.parse(Buffer.from(sanitizedPayload, "hex").toString("utf8"))).toEqual({
			entitlement_subscription_id: placeholder,
		});

		const subscriptionKey = ["subscription", "id"].join("_");
		const textPayload = Buffer.from(`${subscriptionKey}=${live}`, "utf8").toString("hex");
		const [sanitizedTextPayload] = sanitizeAzureSubscriptionIds(`${textPayload}:${suffix}`).split(":");
		expect(Buffer.from(sanitizedTextPayload, "hex").toString("utf8")).toBe(`${subscriptionKey}=${placeholder}`);

		const unrelated = "00000000-0000-0000-0000-000000000000";
		const unrelatedSource = `${subscriptionKey} = ""; ${["client", "id"].join("_")} = "${unrelated}"`;
		expect(sanitizeAzureSubscriptionIds(unrelatedSource)).toBe(unrelatedSource);

		const binaryEnvelope = `${"ff".repeat(16)}:${suffix}`;
		expect(sanitizeAzureSubscriptionIds(binaryEnvelope)).toBe(binaryEnvelope);
	});

	it("replaces globally routable IPv4 examples deterministically", () => {
		const publicAddress = ["8", "8", "4", "4"].join(".");
		const result = sanitizePublicIpv4Examples(`primary=${publicAddress} secondary=${publicAddress}`);

		expect(result).not.toContain(publicAddress);
		const replacements = result.match(/(?:192\.0\.2|198\.51\.100|203\.0\.113)\.[0-9]+/g);
		expect(replacements).toHaveLength(2);
		expect(replacements?.[0]).toBe(replacements?.[1]);
	});

	it("normalizes broad public prefixes into RFC 5737 space", () => {
		const publicAddress = ["8", "8", "4", "4"].join(".");
		const result = sanitizePublicIpv4Examples(`prefix=${publicAddress}/8`);

		expect(result).toMatch(/(?:192\.0\.2|198\.51\.100|203\.0\.113)\.0\/24/);
	});

	it("preserves documentation, protocol, version, and SVG coordinate syntax", () => {
		const source = [
			"documentation=192.0.2.10",
			"shared=100.64.0.1",
			"multicast=224.0.0.251",
			"browserVersion=136.0.0.0",
			'<svg><path d="M0 0 4.254.141.138 Z"/></svg>',
		].join("\n");

		expect(sanitizePublicIpv4Examples(source)).toBe(source);
	});
});

it("preserves canonical certificate issuer API identifiers without allowing placeholder identities", () => {
	const references = [
		'["DELETE","/api/config/namespaces/{namespace}/acme_issuers/{name}","ves.io.schema.acme_issuer.API.Delete"]',
		'["GET","/api/config/namespaces/{namespace}/acme_issuers","ves.io.schema.acme_issuer.API.List"]',
		'["GET","/api/config/namespaces/{namespace}/acme_issuers/{name}","ves.io.schema.acme_issuer.API.Get"]',
		'["POST","/api/config/namespaces/{namespace}/acme_issuers","ves.io.schema.acme_issuer.API.Create"]',
		'["PUT","/api/config/namespaces/{namespace}/acme_issuers/{name}","ves.io.schema.acme_issuer.API.Replace"]',
		'"acme-issuers": "other"',
	].join("\n");
	expect(countAcmePlaceholderOccurrences(references)).toBe(0);
	expect(sanitizeAcmePlaceholders(references)).toBe(references);
	const identities = "tenant=ACME company=Acme hostname=acme-issuers.example.com";
	expect(countAcmePlaceholderOccurrences(`${references}\n${identities}`)).toBe(3);
	expect(sanitizeAcmePlaceholders(`${references}\n${identities}`)).toBe(
		`${references}\ntenant=Example company=Example hostname=example-issuers.example.com`,
	);
	for (const value of [
		'"acme-issuers-corp": "tenant"',
		"ves.io.schema.acme_issuer_tenant.API.Get",
		"/acme_issuers.example.com",
	]) {
		expect(countAcmePlaceholderOccurrences(value)).toBe(1);
	}
});
