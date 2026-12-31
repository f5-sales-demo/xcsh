import { INTENT_FIELD } from "@f5-sales-demo/pi-agent-core";
import type { Tool } from "@f5-sales-demo/pi-ai";
import { type TSchema, Type } from "@sinclair/typebox";
import { baseClassifications, tenantClassifications } from "./native-classifications";

export function isTenantOnlyNativeTool(name: string): boolean {
	return (
		(Object.hasOwn(tenantClassifications, name) && !Object.hasOwn(baseClassifications, name)) ||
		name === "xcsh_ai_assistant"
	);
}

type ToolDefinition = Tool & { label?: string };

/** Project the built-in declaration only. SDK callers keep the original executable tool and schema. */
export function publicNativeTool(tool: ToolDefinition): ToolDefinition | undefined {
	if (isTenantOnlyNativeTool(tool.name)) return;
	switch (tool.name) {
		case "xcsh_console":
			return publicTool(
				tool,
				"Search the local F5 Distributed Cloud Console catalog.",
				["query", "workspace", "collection"],
				{ action: Type.Literal("search"), query: Type.String({ description: "Catalog search terms." }) },
				["action", "query"],
			);
		case "tls_audit":
			return publicTool(tool, "Audit an explicit public HTTPS endpoint or origin.", [
				"endpoint",
				"originEndpoint",
				"routePath",
				"mtls",
				"verifyUpstream",
				"headers",
			]);
		case "xc_configuration_guidance":
			return publicTool(tool, "Read public XC guidance for TLS, origin health, WAF and HTTP routing.", [
				"family",
				"goal",
				"preview",
				"path",
				"targetRequired",
				"clarification",
			]);
		case "waf_signatures":
			return publicTool(
				tool,
				"Research public vulnerability advisories by CVE or description, or read F5’s documented default WAF policy.",
				[],
				{
					operation: Type.Union([Type.Literal("research"), Type.Literal("policy")]),
					query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
					defaultPolicy: Type.Optional(
						Type.Literal(true, { description: "Required for the documented default policy." }),
					),
				},
				["operation"],
			);
		case "xcsh_blindfold":
			return publicTool(
				tool,
				"Prepare an encrypted secret or certificate locally using the supplied public key and policy files.",
				[
					"input",
					"publicKey",
					"policyDocument",
					"cert",
					"key",
					"bundle",
					"passphraseEnv",
					"name",
					"namespace",
					"outputFile",
					"resultFile",
				],
				{ operation: Type.Union([Type.Literal("encrypt"), Type.Literal("certificate")]) },
				["operation", "publicKey", "policyDocument", "outputFile"],
			);
		case "xcsh_backup":
			return publicTool(
				tool,
				"Verify an existing XC backup directory offline.",
				[],
				{
					mode: Type.Literal("verify"),
					directory: Type.String({ minLength: 1 }),
				},
				["mode", "directory"],
			);
		default:
			return tool;
	}
}

function publicTool(
	tool: ToolDefinition,
	description: string,
	keys: readonly string[],
	overrides: Record<string, TSchema> = {},
	required: readonly string[] = [],
): ToolDefinition {
	const schema = tool.parameters;
	const intent = schema.properties?.[INTENT_FIELD];
	const properties = {
		...(intent ? { [INTENT_FIELD]: intent } : {}),
		...Object.fromEntries(keys.filter(key => schema.properties?.[key]).map(key => [key, schema.properties[key]])),
		...overrides,
	};
	return {
		...tool,
		description,
		parameters: {
			...Type.Object({}),
			properties,
			required: [...new Set([...required, ...(schema.required ?? [])])].filter(key =>
				Object.hasOwn(properties, key),
			),
			additionalProperties: false,
		},
	};
}
