import { Container, Ellipsis, Markdown, truncateToWidth } from "@f5-sales-demo/pi-tui";
import { getProjectDir } from "@f5-sales-demo/pi-utils";
import { getMarkdownTheme, theme } from "../theme/theme";

const OPEN = "<proposed_plan>";
const CLOSE = "</proposed_plan>";

interface PlanTextBlock {
	kind: "prose" | "plan";
	markdown: string;
}

/** Split display text without changing the assistant message or its approval state. */
export function splitProposedPlan(text: string, streaming: boolean): PlanTextBlock[] | undefined {
	const blocks: PlanTextBlock[] = [];
	const lines = text.split(/\r?\n/);
	let kind: PlanTextBlock["kind"] = "prose";
	let buffered: string[] = [];
	let fence = "";
	let found = false;
	const flush = () => {
		const markdown = buffered.join("\n").trim();
		if (markdown || kind === "plan") blocks.push({ kind, markdown });
		buffered = [];
	};

	for (const [index, line] of lines.entries()) {
		const marker = kind === "prose" ? /^\s*(`{3,}|~{3,})/.exec(line)?.[1] : undefined;
		if (marker) {
			if (!fence) fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length) fence = "";
			buffered.push(line);
			continue;
		}
		const tag = kind === "prose" ? OPEN : CLOSE;
		const candidate = line.trim();
		if (!fence && candidate === tag) {
			found = true;
			flush();
			kind = kind === "prose" ? "plan" : "prose";
		} else if (!fence && streaming && index === lines.length - 1 && candidate && tag.startsWith(candidate)) {
			found = true;
		} else {
			buffered.push(line);
		}
	}
	if (!found) return;
	flush();
	return blocks;
}

/** Proposed plan transcript cell shared by live and replayed assistant messages. */
export class PlanPreviewComponent extends Container {
	readonly #body: Markdown;

	constructor(content: string) {
		super();
		this.#body = new Markdown(
			content || "*(empty)*",
			2,
			1,
			getMarkdownTheme(),
			{
				bgColor: text => theme.bg("customMessageBg", text),
			},
			{
				blockStyle: "compact",
				linkBasePath: getProjectDir(),
			},
		);
		this.addChild(this.#body);
	}

	override render(width: number): string[] {
		const title = theme.fg("dim", "• ") + theme.bold("Proposed Plan");
		const body = this.#body.render(width);
		return width >= 15
			? [title, "", ...body]
			: [title, "", ...body].map(line => truncateToWidth(line, width, Ellipsis.Omit));
	}
}
