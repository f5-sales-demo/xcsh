import { Text } from "@f5-sales-demo/pi-tui";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme } from "../modes/theme/theme";
import { renderStatusLine } from "../tui";

export const xcshAIAssistantRenderer = {
	renderCall(args: { question?: string }, _options: RenderResultOptions, theme: Theme) {
		const question = args.question?.replace(/\s+/g, " ") ?? "question";
		return new Text(
			renderStatusLine(
				{ icon: "pending", title: "XC AI Assistant", description: theme.fg("muted", question.slice(0, 80)) },
				theme,
			),
			0,
			0,
		);
	},
	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean },
		options: RenderResultOptions,
		_theme: Theme,
	) {
		const text = result.content.find(item => item.type === "text")?.text ?? "No answer returned.";
		const detail =
			options.expanded && result.details
				? `\n\nStructured detail (redacted):\n${JSON.stringify(result.details, null, 2)}`
				: "";
		return new Text(text + detail, 0, 0);
	},
};
