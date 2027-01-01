import { Text } from "@f5-sales-demo/pi-tui";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme } from "../modes/theme/theme";
import { projectDocsReceipt } from "../project-docs/authoring";
import { renderStatusLine } from "../tui";
import { formatErrorMessage, replaceTabs } from "./render-utils";
import { stripApiTerminalControls } from "./xcsh-api-presentation";

export const projectDocsRenderer = {
	renderCall(args: unknown, _options: RenderResultOptions, theme: Theme) {
		const action = args && typeof args === "object" && "action" in args ? args.action : undefined;
		const title = action === "apply" ? "Write project documentation" : "Inspect project documentation";
		return new Text(renderStatusLine({ icon: "pending", title }, theme), 0, 0);
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean },
		options: RenderResultOptions,
		theme: Theme,
	) {
		if (result.isError) {
			return new Text(formatErrorMessage(result.content[0]?.text, theme), 0, 0);
		}
		if (!projectDocsReceipt(result.details))
			return new Text(theme.fg("muted", "Inspected project documentation"), 0, 0);
		const { folders, files, sources } = result.details;
		const build =
			"build" in result.details && typeof result.details.build === "string" ? result.details.build : undefined;
		const lines = [renderStatusLine({ icon: "success", title: "Project documentation", description: build }, theme)];
		if (folders.length) lines.push(theme.fg("muted", `Created ${folders.join(", ")}`));
		if (!files.length) lines.push(theme.fg("muted", "The page was already up to date."));
		for (const file of files) {
			lines.push(theme.fg("accent", file.path));
			const diff = replaceTabs(stripApiTerminalControls(file.diff)).split("\n");
			for (const line of options.expanded ? diff : diff.slice(0, 4)) {
				lines.push(theme.fg(line.startsWith("+") ? "success" : line.startsWith("-") ? "error" : "muted", line));
			}
			if (!options.expanded && diff.length > 4) lines.push(theme.fg("muted", `… ${diff.length - 4} more lines`));
		}
		for (const source of sources) lines.push(theme.fg("muted", source));
		return new Text(lines.join("\n"), 0, 0);
	},
	mergeCallAndResult: true,
};
