import type { AssistantMessage, ImageContent, Usage } from "@f5-sales-demo/pi-ai";
import { isAbliterationRoute } from "@f5-sales-demo/pi-ai/providers/abliteration";
import { Container, Image, Markdown, type MarkdownMediaOptions, Spacer, Text } from "@f5-sales-demo/pi-tui";
import type {
	MarkdownOptions,
	MarkdownTranscriptBlock,
	MarkdownTranscriptRow,
} from "@f5-sales-demo/pi-tui/components/markdown";
import { formatNumber, logger } from "@f5-sales-demo/pi-utils";
import { type Settings, settings } from "../../config/settings";
import { hasPendingMermaid, mermaidThemeSignature, prerenderMermaid } from "../../modes/theme/mermaid-cache";
import { getMarkdownTheme, theme } from "../../modes/theme/theme";
import { f5StatuspageSourceUrl } from "../../services/statuspage/statuspage";
import { resolveImageOptions } from "../../tools/render-utils";
import { isReaderLink } from "./artifact-destination";
import { PlanPreviewComponent, splitProposedPlan } from "./plan-preview";
import { offsetTranscriptRow, safeTranscriptCopy } from "./transcript-selection";

export function shouldHideThinkingBlock(displaySettings: Pick<Settings, "get">, provider?: string): boolean {
	if (provider && isAbliterationRoute(provider)) {
		const visibility = displaySettings.get("display.abliterationThinkingBlocks");
		if (visibility !== "follow-profile") return visibility === "hide";
	}
	return displaySettings.get("hideThinkingBlock");
}

function hideThinkingBlocks(content: AssistantMessage["content"]): AssistantMessage["content"] {
	const visible: AssistantMessage["content"] = [];
	let skippedThinking = false;
	for (const block of content) {
		if (block.type === "thinking" || block.type === "redactedThinking") {
			skippedThinking = true;
			continue;
		}
		const previous = visible.at(-1);
		if (
			skippedThinking &&
			previous?.type === "text" &&
			block.type === "text" &&
			(previous.phase ?? "final_answer") === (block.phase ?? "final_answer")
		) {
			// Reasoning can interrupt a word or Markdown construct mid-stream.
			visible[visible.length - 1] = { ...previous, text: previous.text + block.text };
		} else {
			visible.push(block);
		}
		skippedThinking = false;
	}
	return visible;
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	transcriptRows = new Map<number, MarkdownTranscriptRow>();
	transcriptBlocks: MarkdownTranscriptBlock[] = [];
	get transcriptCopyText(): string | undefined {
		if (
			this.#streaming ||
			!this.#lastMessage ||
			this.#lastMessage.stopReason === "aborted" ||
			this.#lastMessage.stopReason === "error"
		)
			return undefined;
		const { content, provider } = this.#lastMessage;
		const visibleContent =
			this.displaySettings && shouldHideThinkingBlock(this.displaySettings, provider)
				? hideThinkingBlocks(content)
				: content;
		return (
			visibleContent
				.flatMap(part => (part.type === "text" ? [part.text] : []))
				.join("\n")
				.trim() || undefined
		);
	}
	get preparedAnswerFor(): string | undefined {
		return this.#lastMessage?.preparedAnswerFor;
	}
	isCloudstatusSourceLink(href: string): boolean {
		return this.preparedAnswerFor === "xcsh_cloudstatus" && f5StatuspageSourceUrl(href) !== undefined;
	}
	get streaming(): boolean {
		return this.#streaming;
	}
	#contentContainer: Container;
	#lastMessage?: AssistantMessage;
	#streaming = false;
	#prerenderInFlight = false;
	#toolImagesByCallId = new Map<string, ImageContent[]>();
	#usageInfo?: Usage;

	constructor(
		message?: AssistantMessage,
		private readonly displaySettings?: Pick<Settings, "get">,
		private readonly markdownMediaOptions?: MarkdownMediaOptions,
		private readonly linkLabel?: MarkdownOptions["linkLabel"],
	) {
		super();

		// Container for text/thinking content
		this.#contentContainer = new Container();
		this.addChild(this.#contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		if (this.#lastMessage) {
			this.updateContent(this.#lastMessage, this.#streaming);
		}
	}

	setToolResultImages(toolCallId: string, images: ImageContent[]): void {
		if (!toolCallId) return;
		const validImages = images.filter(img => img.type === "image" && img.data && img.mimeType);
		if (validImages.length === 0) {
			this.#toolImagesByCallId.delete(toolCallId);
		} else {
			this.#toolImagesByCallId.set(toolCallId, validImages);
		}
		if (this.#lastMessage) {
			this.updateContent(this.#lastMessage, this.#streaming);
		}
	}

	setUsageInfo(usage: Usage): void {
		this.#usageInfo = usage;
		if (this.#lastMessage) {
			this.updateContent(this.#lastMessage, this.#streaming);
		}
	}

	#renderToolImages(): void {
		const images = Array.from(this.#toolImagesByCallId.values()).flat();
		if (!images.length) return;
		this.#contentContainer.addChild(new Spacer(1));
		for (const [index, image] of images.entries())
			this.#contentContainer.addChild(
				new Image(
					image.data,
					image.mimeType,
					{ fallbackColor: text => theme.fg("toolOutput", text) },
					{
						...resolveImageOptions(),
						filename: `Tool image ${index + 1}`,
						disabled: () => !settings.get("terminal.showImages"),
					},
				),
			);
	}
	#triggerMermaidPrerender(content: AssistantMessage["content"]): void {
		// ASCII/Unicode mermaid renders in any terminal — do NOT gate on image protocol.
		if (this.#prerenderInFlight) return;

		const sig = mermaidThemeSignature(theme);
		// Check if any text content has pending mermaid blocks
		const hasPending = content.some(c => c.type === "text" && c.text.trim() && hasPendingMermaid(c.text, sig));
		if (!hasPending) return;

		this.#prerenderInFlight = true;

		// Fire off background prerender
		void (async () => {
			try {
				for (const block of content) {
					if (block.type === "text" && block.text.trim() && hasPendingMermaid(block.text, sig)) {
						prerenderMermaid(block.text, theme);
					}
				}
			} catch (error) {
				logger.warn("Background mermaid prerender failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				this.#prerenderInFlight = false;
				// Invalidate to re-render with cached images
				this.invalidate();
			}
		})();
	}

	#addProse(text: string): void {
		if (!text.trim()) return;
		this.#contentContainer.addChild(
			new Markdown(text.trim(), 0, 0, getMarkdownTheme(), undefined, {
				codeBlockIndent: 2,
				trackTranscript: true,
				mediaOptions: this.markdownMediaOptions,
				interactiveLink: href => !this.isCloudstatusSourceLink(href) && isReaderLink(href),
				terminalLink: href =>
					(this.displaySettings ?? settings).get("tui.hyperlinks") !== "off" && this.isCloudstatusSourceLink(href),
				linkLabel: this.linkLabel,
			}),
		);
	}

	renderWithGutter(width: number, innerWidth: number, applyGutter: (lines: string[]) => string[]): string[] {
		return this.#renderBlocks(width, innerWidth, applyGutter);
	}

	override render(width: number): string[] {
		return this.#renderBlocks(width, width, lines => lines);
	}

	#renderBlocks(width: number, innerWidth: number, applyGutter: (lines: string[]) => string[]): string[] {
		const result: string[] = [];
		this.transcriptRows.clear();
		this.transcriptBlocks = [];
		const gutter = width - innerWidth === 0 ? 0 : 2;
		let ordinaryLines: string[] = [];
		for (const child of this.#contentContainer.children) {
			if (child instanceof PlanPreviewComponent) {
				if (ordinaryLines.some(line => Bun.stripANSI(line).trim())) ordinaryLines.push("");
				result.push(...applyGutter(ordinaryLines), ...child.render(width), "");
				ordinaryLines = [];
			} else {
				const rows = child.render(innerWidth);
				if (child instanceof Markdown) {
					const rowOffset = result.length + ordinaryLines.length;
					const source = child.sourceText;
					const passes = safeTranscriptCopy(source) === source;
					for (let row = 0; row < rows.length; row++) {
						const entry = child.transcriptRows[row];
						if (entry) this.transcriptRows.set(rowOffset + row, offsetTranscriptRow(entry, gutter, passes));
					}
					for (const block of child.transcriptBlocks) {
						this.transcriptBlocks.push({ ...block, start: block.start + rowOffset, end: block.end + rowOffset });
					}
				}
				for (const row of rows) ordinaryLines.push(row);
			}
		}
		if (ordinaryLines.length) result.push(...applyGutter(ordinaryLines));
		else if (result.length) result.pop();
		return result;
	}

	updateContent(message: AssistantMessage, streaming = false): void {
		this.#lastMessage = message;
		this.#streaming = streaming;

		// Clear content container
		this.#contentContainer.clear();

		const hideThinking = this.displaySettings && shouldHideThinkingBlock(this.displaySettings, message.provider);
		const visibleContent = hideThinking ? hideThinkingBlocks(message.content) : message.content;
		this.#triggerMermaidPrerender(visibleContent);
		const lastBlock = message.content.findLast(block => block.type !== "text" || block.text.trim());
		const showThinkingIndicator = hideThinking && streaming && lastBlock?.type === "thinking";
		const isVisible = (block: AssistantMessage["content"][number]) =>
			(block.type === "text" && block.text.trim()) || (block.type === "thinking" && block.thinking.trim());

		if (showThinkingIndicator || visibleContent.some(isVisible)) {
			this.#contentContainer.addChild(new Spacer(1));
		}

		// Render content in order
		for (let i = 0; i < visibleContent.length; i++) {
			const content = visibleContent[i];
			if (content.type === "text") {
				const parts = [content.text];
				while (visibleContent[i + 1]?.type === "text") {
					const part = visibleContent[++i];
					if (part.type === "text") parts.push(part.text);
				}
				const blocks = splitProposedPlan(parts.join("\n"), streaming);
				if (!blocks) {
					for (const part of parts) this.#addProse(part);
				} else {
					for (const block of blocks) {
						if (block.kind === "plan") this.#contentContainer.addChild(new PlanPreviewComponent(block.markdown));
						else this.#addProse(block.markdown);
					}
				}
			} else if (content.type === "thinking" && content.thinking.trim()) {
				this.#contentContainer.addChild(
					new Markdown(content.thinking.trim(), 0, 0, getMarkdownTheme(), {
						color: (text: string) => theme.fg("thinkingText", text),
						italic: true,
					}),
				);
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				if (visibleContent.slice(i + 1).some(isVisible)) {
					this.#contentContainer.addChild(new Spacer(1));
				}
			}
		}

		if (showThinkingIndicator) {
			this.#contentContainer.addChild(new Text(theme.italic(theme.fg("thinkingText", "Thinking...")), 0, 0));
		}

		this.#renderToolImages();
		// Check if aborted - show after partial content
		// But only if there are no tool calls (tool execution components will show the error)
		const hasToolCalls = message.content.some(c => c.type === "toolCall");
		if (!hasToolCalls || (message.recoveryId && message.stopReason === "error")) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				this.#contentContainer.addChild(new Spacer(1));
				this.#contentContainer.addChild(new Text(theme.fg("warning", abortMessage), 0, 0));
			} else if (message.stopReason === "error") {
				const fullError = message.errorMessage || "Unknown error";
				const errorMsg = message.recoveryId
					? message.recoveryFailure?.kind === "blocked"
						? message.recoveryFailure.reason
						: fullError.split(/\r?\n/, 1)[0]
					: fullError;
				this.#contentContainer.addChild(new Spacer(1));
				this.#contentContainer.addChild(new Text(theme.fg("error", `Error: ${errorMsg}`), 0, 0));
			}
		}

		// Token usage metadata
		if (settings.get("display.showTokenUsage") && this.#usageInfo) {
			const usage = this.#usageInfo;
			const totalInput = usage.input + usage.cacheWrite;
			const parts: string[] = [];
			parts.push(`${theme.icon.input} ${formatNumber(totalInput)}`);
			parts.push(`${theme.icon.output} ${formatNumber(usage.output)}`);
			if (usage.cacheRead > 0) {
				parts.push(`cache: ${formatNumber(usage.cacheRead)}`);
			}
			this.#contentContainer.addChild(new Spacer(1));
			this.#contentContainer.addChild(new Text(theme.fg("dim", parts.join("  ")), 0, 0));
		}
	}
}
