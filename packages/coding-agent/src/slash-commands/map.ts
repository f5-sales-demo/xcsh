import { Value } from "@sinclair/typebox/value";
import { validateMediaToolResultV1 } from "../media/tool-result";
import { safeToolText } from "../modes/components/tool-evidence";
import { createTranscriptToolCard } from "../modes/components/tool-execution";
import type { InteractiveModeContext } from "../modes/types";
import { MAP_TOOL_NAME } from "../routing/regional-edge-intent";
import { renderMapSchema } from "../tools/render-map";

export async function handleMap(args: string, ctx: InteractiveModeContext): Promise<void> {
	const input = args.trim();
	const [, operation = "", value = ""] = /^([^\s]+)(?:\s+([\s\S]+))?$/.exec(input) ?? [];
	if (!operation || operation === "regional-edges") {
		if (value.length > 240 || /[\x00-\x1f\x7f]/.test(value)) {
			ctx.showError("Invalid Regional Edge query.");
			return;
		}
		await ctx.openRegionalEdgeMap({ query: value || undefined });
		return;
	}
	if (operation !== "plot" || !value) {
		ctx.showError("Use /map [regional-edges [query]|plot <JSON>].");
		return;
	}

	let params: unknown;
	try {
		params = JSON.parse(value);
	} catch {
		ctx.showError("Use /map plot with a JSON object containing title and locations.");
		return;
	}
	if (!Value.Check(renderMapSchema, params)) {
		ctx.showError("Invalid map parameters. Provide title, locations, and optional basemap, savePath, or overwrite.");
		return;
	}
	const session = ctx.session;
	const tool = session.getPreparedTool(MAP_TOOL_NAME);
	if (!tool) {
		ctx.showError("Map is unavailable in this session.");
		return;
	}
	const sessionId = session.sessionId;
	const controller = new AbortController();
	const removeDisposeHook = session.addBeforeDisposeHook(() => controller.abort());
	const current = () => ctx.session === session && session.sessionId === sessionId && !ctx.shutdownRequested;
	const id = `map-${crypto.randomUUID()}`;
	const request = { ...params, operation: "plot" };
	try {
		const result = await tool.execute(id, request, controller.signal);
		if (!current()) return;
		const card = createTranscriptToolCard(ctx, MAP_TOOL_NAME, request, id);
		card.child.updateResult(result, false, id);
		card.setDone("success");
		if (result.details) {
			const { descriptor } = validateMediaToolResultV1(result.details);
			ctx.addMessageToChat({ role: "media", media: descriptor, timestamp: Date.now() });
		}
		ctx.ui.requestRender();
	} catch (error) {
		if (current() && !controller.signal.aborted)
			ctx.showError(safeToolText(error instanceof Error ? error.message : "Map plotting failed."));
	} finally {
		removeDisposeHook();
	}
}
