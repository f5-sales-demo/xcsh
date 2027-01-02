import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import {
	DOCS_MAX_QUERY_BYTES,
	DOCS_TOOL_NAME,
	type DocsResult,
	docsSources,
	formatDocs,
	retrieveDocs,
} from "../services/docs";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		query: Type.Optional(
			Type.String({
				maxLength: DOCS_MAX_QUERY_BYTES,
				description:
					"The user's documentation question. Include any project name, requested language, or exact Terraform role and field path in this query string. Omit for the portal directory.",
			}),
		),
		source: Type.Optional(
			Type.Union(
				docsSources.map(source => Type.Literal(source)),
				{
					description:
						"portal for sales demo and project pages, f5 for bundled product/support docs, terraform for pinned provider guidance. Honor the user's explicit source.",
				},
			),
		),
	},
	{ additionalProperties: false },
);

export const kNativeDocsTool = Symbol("xcsh_docs.native");

export class XcshDocsTool implements AgentTool<typeof schema, DocsResult> {
	readonly [kNativeDocsTool] = true;
	readonly name = DOCS_TOOL_NAME;
	readonly label = "Documentation";
	readonly description =
		"Retrieve cited sales demo, project, F5 product or Terraform provider documentation. The only arguments are query and source. Results include provenance and evidence gaps.";
	readonly parameters = schema;

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, request: Static<typeof schema>, signal?: AbortSignal) {
		const result = await retrieveDocs(request, {
			fetchEnabled: this.session.settings.get("fetch.enabled"),
			releaseAllowed: !this.session.resolveTenantReadPath,
			signal,
			resolve: uri => {
				if (!this.session.internalRouter) throw new Error("Bundled documentation is unavailable in this session.");
				return this.session.internalRouter.resolve(uri);
			},
		});
		return { content: [{ type: "text" as const, text: formatDocs(result) }], details: result };
	}
}
