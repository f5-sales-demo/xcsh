import { BorderedLoader } from "../modes/components/bordered-loader";
import type { InteractiveModeContext } from "../modes/types";
import { DOCS_TOOL_NAME, type DocsRequest, type DocsSource, docsSources } from "../services/docs";
import { XcshDocsTool } from "../tools/xcsh-docs";

const usage = "/docs [--source portal|f5|terraform] <question>, or /docs for the portal directory";

export function parseDocsArgs(args: string): DocsRequest {
	const input = args.trim();
	if (!input.startsWith("--")) return input ? { query: input } : {};
	const match = /^--source(?:=|\s+)(\S+)\s+([\s\S]+)$/.exec(input);
	if (!match || !docsSources.includes(match[1] as DocsSource)) throw new Error(usage);
	return { source: match[1] as DocsSource, query: match[2] };
}

export async function handleDocs(args: string, ctx: InteractiveModeContext): Promise<void> {
	const session = ctx.session;
	const registered = session.getPreparedTool(DOCS_TOOL_NAME);
	if (!(registered instanceof XcshDocsTool)) {
		ctx.showError("Documentation retrieval is disabled by the current tool policy.");
		return;
	}
	const tool: XcshDocsTool = registered;
	const sessionId = session.sessionId;
	const current = () =>
		ctx.session === session &&
		session.sessionId === sessionId &&
		!session.isDisposing &&
		!session.isSessionChanging &&
		session.getPreparedTool(DOCS_TOOL_NAME) === tool;
	try {
		const request = parseDocsArgs(args);
		const result = await ctx.showHookCustom<Awaited<ReturnType<XcshDocsTool["execute"]>> | Error | undefined>(
			(ui, theme, _keys, done) => {
				const loader = new BorderedLoader(ui, theme, "Retrieving documentation");
				loader.onAbort = () => done(undefined);
				void tool.execute("docs", request, loader.signal).then(
					value => {
						if (!loader.signal.aborted) done(value);
					},
					error => {
						if (!loader.signal.aborted) done(error instanceof Error ? error : new Error(String(error)));
					},
				);
				return loader;
			},
		);
		if (!result || !current()) return;
		if (result instanceof Error) throw result;
		await session.sendCustomMessage(
			{ customType: "Documentation", content: result.content[0].text, display: true },
			{ deliverAs: "nextTurn" },
		);
		ctx.rebuildChatFromMessages();
	} catch (error) {
		if (current()) ctx.showError(error instanceof Error ? error.message : String(error));
	}
}
