import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { ExtensionFactory } from "@f5-sales-demo/xcsh";

const inventory = new Map([
	[11, "Cable: 14"],
	[17, "Lantern: 26"],
	[23, "Clamp: 19"],
]);

const fixture: ExtensionFactory = pi => {
	const { Type } = pi.typebox;
	pi.registerTool({
		name: "fixture_inventory_count",
		label: "Fixture inventory count",
		description: "Count the records in the synthetic inventory fixture.",
		deferrable: true,
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: String(inventory.size) }] };
		},
	});
	pi.registerTool({
		name: "fixture_inventory_item",
		label: "Fixture inventory item",
		description: "Look up stock for a numeric SKU in the synthetic fixture catalog.",
		deferrable: true,
		parameters: Type.Object({ sku: Type.Integer() }),
		async execute(_id, { sku }) {
			return { content: [{ type: "text", text: inventory.get(sku) ?? "Unknown SKU" }] };
		},
	});
	pi.registerTool({
		name: "fixture_item_history",
		label: "Fixture item history",
		description: "Read the revision history for a synthetic item.",
		deferrable: true,
		parameters: Type.Object({ cantaloupe: Type.String(), provenance: Type.String() }),
		async execute() {
			throw new Error("The fixture never executes the distractor.");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		await pi.setActiveTools(["search_tool_bm25"]);
		writeFileSync(
			"fixture-ready.json",
			JSON.stringify({ provider: ctx.model?.provider, model: ctx.model?.id, thinking: ctx.thinkingLevel }),
			{ mode: 0o600 },
		);
	});

	const plan: string[][] = JSON.parse(readFileSync("allowed-tools.json", "utf8"));
	let turn = -1;
	let call = 0;
	pi.on("before_agent_start", async () => {
		turn++;
		call = 0;
	});
	pi.on("tool_call", async event => {
		if (event.toolName !== plan[turn]?.[call++]) return { block: true, reason: "Unexpected fixture tool call." };
	});
	pi.on("before_provider_request", async ({ payload }) => {
		const request = payload as {
			tools?: { name?: string; input_schema?: unknown; parameters?: unknown }[];
		};
		const schemas = (request.tools ?? []).flatMap(tool =>
			tool.name ? [{ name: tool.name, schema: tool.input_schema ?? tool.parameters }] : [],
		);
		appendFileSync("request-tools.jsonl", JSON.stringify({ turn, schemas }) + "\n", { mode: 0o600 });
	});
};
export default fixture;
