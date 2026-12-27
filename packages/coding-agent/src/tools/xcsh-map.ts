import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { regionalEdgePlotLocations } from "../map/regional-edge-plot";
import type { MediaToolResultV1 } from "../media/publish";
import { MAP_TOOL_NAME, mapExcluded } from "../routing/regional-edge-intent";
import { collectNetwork } from "../services/network-evidence/collector";
import { regionalEdgePublicQuery } from "../services/regional-edges";
import type { ToolSession } from "./index";
import { type RenderMapDependencies, RenderMapTool, renderMapSchema } from "./render-map";
import { ToolError } from "./tool-errors";

const mapSchema = Type.Object(
	{
		operation: Type.Union([Type.Literal("regional_edges"), Type.Literal("plot")]),
		query: Type.Optional(Type.String({ maxLength: 240 })),
		...Type.Partial(renderMapSchema).properties,
	},
	{ additionalProperties: false },
);

export class XcshMapTool implements AgentTool<typeof mapSchema, MediaToolResultV1> {
	readonly name = MAP_TOOL_NAME;
	readonly label = "Map";
	readonly parameters = mapSchema;
	readonly description =
		"Generate a map when the user requests one. Use regional_edges for F5 Regional Edges, optionally scoped by a " +
		"continent, country, metro, or site code. Use plot for supplied or researched coordinates. Include source URLs, " +
		"observations, dates and precision for plotted locations. Plot can export PNG and GeoJSON with savePath. " +
		"Use xcsh_cloudstatus for status or location evidence without a visual.";
	readonly strict = false;
	readonly #renderer: RenderMapTool;

	constructor(
		private readonly session: ToolSession,
		private readonly dependencies: RenderMapDependencies & { collect?: typeof collectNetwork } = {},
	) {
		this.#renderer = new RenderMapTool(session, dependencies, MAP_TOOL_NAME);
	}

	async execute(
		id: string,
		params: Static<typeof mapSchema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<MediaToolResultV1>> {
		const question = this.session.getActiveHumanQuestion?.();
		if (question && mapExcluded(question))
			return { content: [{ type: "text", text: "The request excludes a map." }] };
		switch (params.operation) {
			case "plot": {
				const { operation: _operation, ...plot } = params;
				if (!Value.Check(renderMapSchema, plot)) throw new ToolError("Provide valid title and locations for plot.");
				return this.#renderer.execute(id, plot, signal);
			}
			case "regional_edges": {
				const { operation: _operation, query: requested, ...plot } = params;
				if (Object.keys(plot).length) throw new ToolError("Use operation plot for plotting parameters.");
				const query = requested?.trim() ?? "";
				if (query.length > 240 || /[\x00-\x1f\x7f]/.test(query))
					throw new ToolError("Invalid Regional Edge query.");
				const scope = query.toLowerCase() === "world" ? "" : regionalEdgePublicQuery(query);
				const report = await (this.dependencies.collect ?? collectNetwork)("locations", scope, signal);
				const locations = regionalEdgePlotLocations(report);
				if (!locations.length) {
					const message =
						report.status === "complete"
							? query
								? `No Regional Edges match “${query}”.`
								: "No Regional Edges were published."
							: "Regional Edge location evidence is unavailable for this request.";
					return { content: [{ type: "text", text: message }] };
				}
				return this.#renderer.execute(id, { title: "F5 Regional Edges", locations }, signal);
			}
		}
	}
}
