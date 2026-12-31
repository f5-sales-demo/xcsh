import { parseArgs } from "node:util";
import { type ConsoleQuery, consoleContext, formatConsoleLookup, lookupConsole } from "../internal-urls/console-links";
import { ReportDetailsComponent } from "../modes/components/selector-frame";
import type { InteractiveModeContext } from "../modes/types";
import { captureContextExecution } from "../services/context-execution";
import { urlHyperlink } from "../tui/hyperlink";

const usage =
	"/console search <text> | link <kind-or-route-id> [name] [--workspace WORKSPACE] [--namespace NS] [--object-namespace NS] [--collection forms|api-fields|workflows]";

export function parseConsoleArgs(args: string): ConsoleQuery {
	const {
		positionals: [action, ...terms],
		values,
	} = parseArgs({
		args: args.trim().split(/\s+/).filter(Boolean),
		allowPositionals: true,
		options: {
			workspace: { type: "string" },
			namespace: { type: "string" },
			"object-namespace": { type: "string" },
			collection: { type: "string" },
		},
	});
	const collection = values.collection;
	if (
		(action !== "search" && action !== "link") ||
		!terms.length ||
		(action === "link" && (terms.length > 2 || collection)) ||
		(collection !== undefined && collection !== "forms" && collection !== "api-fields" && collection !== "workflows")
	)
		throw new Error(usage);
	return {
		action,
		query: action === "search" ? terms.join(" ") : terms[0]!,
		name: action === "link" ? terms[1] : undefined,
		workspace: values.workspace,
		namespace: values.namespace,
		objectNamespace: values["object-namespace"],
		collection,
	};
}

export async function handleConsole(args: string, ctx: InteractiveModeContext) {
	let query: ConsoleQuery;
	try {
		query = parseConsoleArgs(args);
	} catch {
		ctx.showStatus(ctx.session.hasAuthenticatedXcContext() ? usage : "/console search <text>");
		return;
	}
	const lookup = lookupConsole(consoleContext(captureContextExecution(ctx.settings)), query);
	if (!lookup.links.length && !lookup.matches.length) {
		ctx.showStatus(lookup.message);
		return;
	}
	const content = lookup.links.length
		? lookup.links.map(link => `${urlHyperlink(link.url, link.label)}\n${link.url}`).join("\n")
		: formatConsoleLookup(lookup).split("\n").slice(1).join("\n");
	await ctx.showHookCustom(
		(ui, _theme, _keys, done) =>
			new ReportDetailsComponent(
				"Console",
				lookup.message,
				content,
				() => done(undefined),
				() => ui.terminal.rows,
			),
		{ overlay: true, fullscreen: true },
	);
}
