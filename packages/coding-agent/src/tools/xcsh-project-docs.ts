import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import type { ProjectDocsDraft, ProjectDocsReceipt } from "../project-docs/authoring";

export const PROJECT_DOCS_TOOL = "xcsh_project_docs";

const page = Type.String({ maxLength: 200 });
const parameters = Type.Union([
	Type.Object({ action: Type.Literal("list") }, { additionalProperties: false }),
	Type.Object({ action: Type.Literal("read"), path: page }, { additionalProperties: false }),
	Type.Object({ action: Type.Literal("inspect"), path: page }, { additionalProperties: false }),
	Type.Object(
		{
			action: Type.Literal("apply"),
			revision: Type.String({ maxLength: 36, description: "Revision from inspect in this turn." }),
			content: Type.String({ maxLength: 131072, description: "Complete Markdown or MDX page content." }),
			sources: Type.Array(Type.String({ maxLength: 1024 }), { maxItems: 12 }),
		},
		{ additionalProperties: false },
	),
]);

export class ProjectDocsTool implements AgentTool<typeof parameters, ProjectDocsReceipt | undefined> {
	readonly name = PROJECT_DOCS_TOOL;
	readonly label = "Project documentation";
	readonly description =
		"List the current project's docs pages, inspect the chosen page and bind the revision, then apply the requested documentation change.";
	readonly parameters = parameters;

	constructor(
		private readonly draft: ProjectDocsDraft,
		private readonly applied: (result: ProjectDocsReceipt) => void,
	) {}

	async execute(_id: string, input: Static<typeof parameters>, signal?: AbortSignal) {
		signal?.throwIfAborted();
		if (input.action === "list")
			return { content: [{ type: "text" as const, text: JSON.stringify(this.draft.list()) }], details: undefined };
		if (input.action === "read")
			return {
				content: [{ type: "text" as const, text: JSON.stringify(this.draft.read(input.path)) }],
				details: undefined,
			};
		if (input.action === "inspect")
			return {
				content: [{ type: "text" as const, text: JSON.stringify(this.draft.inspect(input.path)) }],
				details: undefined,
			};
		const details = this.draft.apply(input.revision, input.content, input.sources);
		this.applied(details);
		return {
			content: [
				{
					type: "text" as const,
					text: JSON.stringify({
						path: details.path,
						platform: details.platform,
						method: details.method,
						folders: details.folders,
						files: details.files.map(file => file.path),
						sources: details.sources,
					}),
				},
			],
			details,
		};
	}
}
