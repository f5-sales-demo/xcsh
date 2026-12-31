import type { AgentTool, PluginPresentation, PluginView } from "@f5-sales-demo/pi-agent-core";
import { sanitizeText } from "@f5-sales-demo/pi-natives";
import {
	Box,
	type Component,
	Container,
	getImageDimensions,
	getKeybindings,
	Image,
	imageFallback,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import type { MarkdownLinkSpan } from "@f5-sales-demo/pi-tui/components/markdown";
import { getProjectDir, logger } from "@f5-sales-demo/pi-utils";
import { settings } from "../../config/settings";
import { computeEditDiff, computeHashlineDiff, computePatchDiff, type DiffError, type DiffResult } from "../../edit";
import { usablePluginView } from "../../extensibility/presentation-validity";
import type { ConsoleLink } from "../../internal-urls/console-links";
import { theme } from "../../modes/theme/theme";
import { TENANT_OVERVIEW_TOOL } from "../../routing/tenant-overview-intent";
import {
	type BrowserScreenshotRecord,
	browserScreenshotHref,
	browserScreenshotLabel,
} from "../../services/browser-screenshots";
import { isCloudstatusReport } from "../../services/cloudstatus/briefing";
import {
	quotaDecision,
	quotaPressureSummary,
	quotaReportFromToolResult,
	quotaRowFields,
} from "../../services/tenant-quota-report";
import { hasNamedTlsConfigurationSummary } from "../../services/tls-audit-summary";
import type { SupportList, SupportTicketSelection } from "../../services/xcsh-support";
import { supportListSummary } from "../../services/xcsh-support-presentation";
import { questionToolRecap } from "../../shared-interactions/answer-recap";
import { BASH_DEFAULT_PREVIEW_LINES, bashHelpPresentation } from "../../tools/bash";
import { DOMAIN_CHALLENGE_TOOL } from "../../tools/domain-challenge-pending";
import { stripInternalArgs } from "../../tools/json-tree";
import { formatTruncationMetaNotice, type OutputMeta } from "../../tools/output-meta";
import { PYTHON_DEFAULT_PREVIEW_LINES } from "../../tools/python";
import { formatExpandHint, replaceTabs, resolveImageOptions } from "../../tools/render-utils";
import { toolRenderers } from "../../tools/renderers";
import { TLS_AUDIT_NAME, TLS_AUDIT_TITLE, tlsAuditPresentation, tlsAuditReport } from "../../tools/tls-audit";
import {
	hasSingleSignatureTable,
	WAF_SIGNATURE_TITLE,
	WAF_SIGNATURE_TOOL_NAME,
	wafSignaturePresentation,
} from "../../tools/waf-signatures";
import type { ConsoleCardLinks } from "../../tools/xcsh-api-console";
import { xcshApiToolRenderer, xcshApiTranscriptView } from "../../tools/xcsh-api-renderer";
import { blindfoldPresentation } from "../../tools/xcsh-blindfold-renderer";
import { isIamToolReport } from "../../tools/xcsh-iam";
import { kPrepareSupportList } from "../../tools/xcsh-support";
import { xcshTenantQuotasRenderer } from "../../tools/xcsh-tenant-quotas";
import { F5_TOOL_BORDER_COLOR, type OutputBlockSection, renderOutputBlock, renderStatusLine } from "../../tui";
import { urlHyperlink } from "../../tui/hyperlink";
import { sanitizeWithImagePassthrough } from "../../utils/image-passthrough";
import type { InteractiveModeContext } from "../types";
import { AnswerRecapComponent } from "./answer-recap";
import { CloudstatusCardComponent } from "./cloudstatus-card";
import { renderDiff } from "./diff";
import { createToolGutter } from "./gutter-block";
import { editorKey } from "./keybinding-hints";
import { dataSections, fallbackResultView, guardedComponent, PluginViewComponent } from "./plugin-view";
import { type SavedScreenshot, ScreenshotThumbnail, showScreenshotThumbnails } from "./screenshot-gallery";
import { type SupportListSortField, supportCaseComparators, supportTicketTable } from "./support-table";
import { safeToolText, safeToolValue, safeToolView } from "./tool-evidence";

function ensureInvalidate(component: unknown): Component {
	const c = component as { render: Component["render"]; invalidate?: () => void };
	if (!c.invalidate) {
		c.invalidate = () => {};
	}
	return c as Component;
}

function cloneToolArgs<T>(args: T): T {
	if (args === null || args === undefined) return args;
	try {
		return structuredClone(args);
	} catch {
		return args;
	}
}

export interface ToolExecutionOptions {
	readScreenshots?: () => readonly BrowserScreenshotRecord[];
	screenshotCaption?: (record: BrowserScreenshotRecord) => string;
	showImages?: boolean; // default: true (only used if terminal supports images)
	editFuzzyThreshold?: number;
	editAllowFuzzy?: boolean;
}

type ToolCardResult = {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: any;
	isError?: boolean;
	isWarning?: boolean;
};

type DisclosureControl = { row: number; start: number; end: number };

export interface TranscriptScreenshot {
	row: number;
	rows: number;
	col: number;
	href: string;
	render(): ReturnType<ScreenshotThumbnail["render"]>;
}

type SupportTableAction = DisclosureControl &
	({ kind: "sort"; field: SupportListSortField } | { kind: "ticket"; selection: SupportTicketSelection });

export interface ToolExecutionHandle {
	stopAnimation?(): void;
	markIncomplete?(): void;
	updateArgs(args: any, toolCallId?: string): void;
	updateResult(
		result: ToolCardResult,
		isPartial?: boolean,
		toolCallId?: string,
		consoleLinks?: ConsoleCardLinks,
	): void;
	setArgsComplete(toolCallId?: string): void;
	setExpanded(expanded: boolean): void;
}

export function createTranscriptToolCard(
	ctx: Pick<InteractiveModeContext, "session" | "sessionManager" | "ui" | "chatContainer">,
	name: string,
	args: unknown,
	id: string,
) {
	const component = new ToolExecutionComponent(
		name,
		args,
		{
			readScreenshots:
				name === "puppeteer" || name === "chrome_console" || name === "xcsh_console"
					? () => ctx.sessionManager.browserScreenshotsForCall(id)
					: undefined,
			screenshotCaption: record => ctx.sessionManager.browserScreenshotCaption(record),
			showImages: settings.get("terminal.showImages"),
			editFuzzyThreshold: settings.get("edit.fuzzyThreshold"),
			editAllowFuzzy: settings.get("edit.fuzzyMatch"),
		},
		ctx.session.getToolByName(name),
		ctx.ui,
		ctx.sessionManager.getCwd(),
		id,
	);
	const gutter = createToolGutter(ctx.ui, component);
	ctx.chatContainer.addChild(new Spacer(1));
	ctx.chatContainer.addChild(gutter);
	return gutter;
}

/**
 * Component that renders a tool call with its result (updateable)
 */
export class ToolExecutionComponent extends Container {
	#contentBox: Box; // Used for custom tools and bash visual truncation
	#contentText: Text; // For built-in tools (with its own padding/bg)
	#multiFileBoxes: (Box | Spacer)[] = []; // Extra boxes for multi-file edit results
	#imageComponents: Image[] = [];
	#imageSpacers: Spacer[] = [];
	#toolName: string;
	readonly disclosureId?: string;
	cloudstatusCard?: CloudstatusCardComponent;
	disclosureControl?: DisclosureControl;
	disclosureDetailsStart?: number;
	artifactLink?: MarkdownLinkSpan & { row: number };
	screenshotLinks: (MarkdownLinkSpan & { row: number })[] = [];
	screenshotThumbnails: TranscriptScreenshot[] = [];
	#thumbnails = new Map<SavedScreenshot, ScreenshotThumbnail>();
	#readScreenshots?: () => readonly BrowserScreenshotRecord[];
	#screenshotCaption?: ToolExecutionOptions["screenshotCaption"];
	supportTableActions: SupportTableAction[] = [];
	#supportSort?: SupportListSortField;
	#selectedSupportCase?: string;
	#incomplete = false;
	#apiCard?: ReturnType<typeof xcshApiTranscriptView>;
	#disclosureSelected = false;
	#disclosureShortcut = "";
	#toolLabel: string;
	#args: any;
	#expanded = false;
	#showImages: boolean;
	#editFuzzyThreshold: number | undefined;
	#editAllowFuzzy: boolean | undefined;
	#isPartial = true;
	#tool?: AgentTool;
	#ui: TUI;
	#cwd: string;
	#result?: ToolCardResult;
	#consoleLinks?: ConsoleCardLinks;
	// Cached edit diff preview (computed when args arrive, before tool executes)
	#editDiffPreview?: DiffResult | DiffError;
	#editDiffArgsKey?: string; // Track which args the preview is for
	// Spinner animation for partial task results
	#spinnerFrame?: number;
	#spinnerInterval?: NodeJS.Timeout;
	#animationStopped = false;
	// Track if args are still being streamed (for edit/write spinner)
	#argsComplete = false;
	// True when this component uses #contentText (fallback path, no custom renderer)
	#usesFallbackText = false;
	#renderState: {
		spinnerFrame?: number;
		expanded: boolean;
		isPartial: boolean;
		renderContext?: Record<string, unknown>;
	} = {
		expanded: false,
		isPartial: true,
	};

	constructor(
		toolName: string,
		args: any,
		options: ToolExecutionOptions = {},
		tool: AgentTool | undefined,
		ui: TUI,
		cwd: string = getProjectDir(),
		toolCallId?: string,
	) {
		super();
		this.#toolName = toolName;
		this.#readScreenshots = options.readScreenshots;
		this.#screenshotCaption = options.screenshotCaption;
		this.disclosureId = toolCallId;
		this.#toolLabel =
			tool?.label ??
			(toolName === TLS_AUDIT_NAME
				? TLS_AUDIT_TITLE
				: toolName === WAF_SIGNATURE_TOOL_NAME
					? WAF_SIGNATURE_TITLE
					: toolName);
		this.#showImages = options.showImages ?? true;
		this.#editFuzzyThreshold = options.editFuzzyThreshold;
		this.#editAllowFuzzy = options.editAllowFuzzy;
		this.#tool = tool;
		this.#ui = ui;
		this.#cwd = cwd;
		this.#args = cloneToolArgs(args);
		// Always create both - contentBox for custom tools/bash/tools with renderers, contentText for other built-ins
		this.#contentBox = new Box(1, 0, (text: string) => theme.bg("toolPendingBg", text));
		this.#contentText = new Text("", 1, 0, (text: string) => theme.bg("toolPendingBg", text));

		// Use Box for custom tools or built-in tools that have renderers
		const hasRenderer = toolName in toolRenderers;
		const hasCustomRenderer = !!(tool?.renderCall || tool?.renderResult || this.#presentation);
		if (hasCustomRenderer || hasRenderer) {
			this.addChild(this.#contentBox);
		} else {
			this.#usesFallbackText = true;
			this.addChild(this.#contentText);
		}

		this.#updateDisplay();
	}

	get #presentation(): PluginPresentation | undefined {
		return (this.#tool?.presentation ??
			(this.#toolName === TLS_AUDIT_NAME
				? tlsAuditPresentation
				: this.#toolName === WAF_SIGNATURE_TOOL_NAME
					? wafSignaturePresentation
					: undefined)) as PluginPresentation | undefined;
	}

	updateArgs(args: any, _toolCallId?: string): void {
		this.#args = cloneToolArgs(args);
		this.#apiCard = undefined;
		this.#updateSpinnerAnimation();
		this.#updateDisplay();
	}

	/**
	 * Signal that args are complete (tool is about to execute).
	 * This triggers diff computation for edit tool.
	 */
	setArgsComplete(_toolCallId?: string): void {
		this.#argsComplete = true;
		this.#updateSpinnerAnimation();
		this.#maybeComputeEditDiff();
	}

	/**
	 * Compute edit diff preview when we have complete args.
	 * This runs async and updates display when done.
	 */
	#maybeComputeEditDiff(): void {
		if (this.#toolName !== "edit") return;

		const edits = this.#args?.edits;
		if (!Array.isArray(edits) || edits.length === 0) return;

		const first = edits[0];
		if (!first || typeof first !== "object") return;

		// Detect mode from first edit entry shape and compute preview for first file
		if ("old_text" in first && "new_text" in first) {
			// Replace mode
			const { path, old_text: oldText, new_text: newText, all } = first;
			if (!path || oldText === undefined || newText === undefined) return;

			const argsKey = JSON.stringify({ path, oldText, newText, all });
			if (this.#editDiffArgsKey === argsKey) return;
			this.#editDiffArgsKey = argsKey;

			computeEditDiff(path, oldText, newText, this.#cwd, true, all, this.#editFuzzyThreshold).then(result => {
				if (this.#editDiffArgsKey === argsKey) {
					this.#editDiffPreview = result;
					this.#updateDisplay();
					this.#ui.requestRender();
				}
			});
		} else if ("path" in first && ("diff" in first || ("op" in first && !("content" in first)))) {
			// Patch mode (has diff or op without content — chunk edits always have content)
			const { path, op, rename, diff } = first;
			if (!path) return;

			const argsKey = JSON.stringify({ path, op, rename, diff });
			if (this.#editDiffArgsKey === argsKey) return;
			this.#editDiffArgsKey = argsKey;

			computePatchDiff({ path, op, rename, diff }, this.#cwd, {
				fuzzyThreshold: this.#editFuzzyThreshold,
				allowFuzzy: this.#editAllowFuzzy,
			}).then(result => {
				if (this.#editDiffArgsKey === argsKey) {
					this.#editDiffPreview = result;
					this.#updateDisplay();
					this.#ui.requestRender();
				}
			});
		} else if ("loc" in first && "path" in first) {
			// Hashline mode — group edits by path, preview first file
			const path = first.path;
			if (!path) return;
			const fileEdits = edits.filter((e: any) => e.path === path);
			const move = this.#args?.move;

			const argsKey = JSON.stringify({ path, edits: fileEdits, move });
			if (this.#editDiffArgsKey === argsKey) return;
			this.#editDiffArgsKey = argsKey;

			computeHashlineDiff({ path, edits: fileEdits, move }, this.#cwd).then(result => {
				if (this.#editDiffArgsKey === argsKey) {
					this.#editDiffPreview = result;
					this.#updateDisplay();
					this.#ui.requestRender();
				}
			});
		}
		// Chunk mode edits don't have a pre-execution diff preview
	}

	updateResult(
		result: ToolCardResult,
		isPartial = false,
		_toolCallId?: string,
		consoleLinks?: ConsoleCardLinks,
	): void {
		this.#result = result;
		if (this.#toolName === "xcsh_cloudstatus" && isCloudstatusReport(result.details)) {
			if (this.cloudstatusCard) this.cloudstatusCard.report = result.details;
			else
				this.cloudstatusCard = new CloudstatusCardComponent(
					this.disclosureId ?? `cloudstatus:${crypto.randomUUID()}`,
					result.details,
					() => this.#ui.requestRender(),
				);
		}
		this.#consoleLinks = isPartial || result.isError ? undefined : consoleLinks;
		this.#apiCard = undefined;
		this.#incomplete = false;
		this.#isPartial = isPartial;
		// When tool is complete, ensure args are marked complete so spinner stops
		if (!isPartial) {
			this.#argsComplete = true;
		}
		this.#updateSpinnerAnimation();
		this.#updateDisplay();
	}

	/**
	 * Get all image blocks from result content and details.images.
	 * Some tools (like generate_image) store images in details to avoid bloating model context.
	 */
	#getAllImageBlocks(): Array<{ data?: string; mimeType?: string }> {
		if (!this.#result) return [];
		const contentImages = this.#result.content?.filter((c: any) => c.type === "image") || [];
		const detailImages = Array.isArray(this.#result.details?.images) ? this.#result.details.images : [];
		const unique = new Map<string, { data?: string; mimeType?: string }>();
		for (const image of [...contentImages, ...detailImages]) {
			if (!image || typeof image !== "object" || (image.data !== undefined && typeof image.data !== "string"))
				continue;
			const key = `${image.mimeType ?? ""}:${new Bun.CryptoHasher("sha256").update(image.data ?? "").digest("hex")}`;
			if (!unique.has(key)) unique.set(key, image);
		}
		return [...unique.values()];
	}

	/**
	 * Start or stop spinner animation based on whether this is a partial task result.
	 */
	#updateSpinnerAnimation(): void {
		// Spinner for: task tool with partial result, or edit/write while args streaming
		const isStreamingArgs = !this.#argsComplete && (this.#toolName === "edit" || this.#toolName === "write");
		const isBackgroundAsyncTask =
			this.#toolName === "task" &&
			(this.#result?.details as { async?: { state?: string } } | undefined)?.async?.state === "running";
		const isPartialTask = this.#isPartial && this.#toolName === "task" && !isBackgroundAsyncTask;
		const isExtensionProgress =
			!!this.#tool?.presentation && this.#isPartial && (this.#argsComplete || !!this.#result);
		const needsSpinner = !this.#animationStopped && (isStreamingArgs || isPartialTask || isExtensionProgress);
		if (needsSpinner && !this.#spinnerInterval) {
			this.#spinnerInterval = setInterval(() => {
				const frameCount = theme.spinnerFrames.length;
				if (frameCount === 0) return;
				this.#spinnerFrame = ((this.#spinnerFrame ?? -1) + 1) % frameCount;
				this.#renderState.spinnerFrame = this.#spinnerFrame;
				this.#ui.requestRender();
			}, 80);
			this.#spinnerInterval.unref();
		} else if (!needsSpinner && this.#spinnerInterval) {
			clearInterval(this.#spinnerInterval);
			this.#spinnerInterval = undefined;
			this.#spinnerFrame = undefined;
			this.#renderState.spinnerFrame = undefined;
		}
	}

	/**
	 * Stop spinner animation and cleanup resources.
	 */
	stopAnimation(): void {
		this.#animationStopped = true;
		if (this.#spinnerInterval) {
			clearInterval(this.#spinnerInterval);
			this.#spinnerInterval = undefined;
		}
		this.#spinnerFrame = undefined;
		this.#renderState.spinnerFrame = undefined;
	}

	setExpanded(expanded: boolean): void {
		if (this.disclosureId) return;
		this.#expanded = expanded;
		this.#updateDisplay();
	}

	setDisclosure(expanded: boolean, selected: boolean, shortcut: string): void {
		if (this.#expanded === expanded && this.#disclosureSelected === selected && this.#disclosureShortcut === shortcut)
			return;
		this.#expanded = expanded;
		this.#disclosureSelected = selected;
		this.#disclosureShortcut = shortcut;
		this.#updateDisplay();
	}

	override unmount(): void {
		this.cloudstatusCard?.unmount();
		for (const preview of this.#thumbnails.values()) preview.dispose();
		this.#thumbnails.clear();
		super.unmount();
	}

	markIncomplete(): void {
		this.#incomplete = true;
		this.#apiCard = undefined;
	}

	setShowImages(show: boolean): void {
		this.#showImages = show;
		this.#updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.#updateDisplay();
	}

	override render(width: number): string[] {
		if (this.cloudstatusCard) return this.cloudstatusCard.render(width);
		this.supportTableActions = [];
		const support = this.#renderSupportResult(width);
		if (support) return support;
		if (this.disclosureId) return this.#renderDisclosure(width);
		const question = questionToolRecap(
			this.#toolName,
			this.#args,
			this.#getTextOutput(),
			!this.#result || this.#isPartial,
			!this.#result?.isError,
		);
		if (question) return new AnswerRecapComponent(question.recap, question.evidence, this.#expanded).render(width);
		// For fallback tools (no custom renderer), regenerate text with the
		// correct width at render-time instead of using the hardcoded default.
		if (this.#usesFallbackText) {
			this.#contentText.setText(this.#formatToolExecution(width));
		}
		return super.render(width);
	}

	#updateDisplay(): void {
		// Set background based on state
		const bgFn = this.#isPartial
			? (text: string) => theme.bg("toolPendingBg", text)
			: this.#result?.isError
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		// Sync shared mutable render state for component closures
		this.#renderState.expanded = this.#expanded;
		this.#renderState.isPartial = this.#isPartial;
		this.#renderState.spinnerFrame = this.#spinnerFrame;

		if (this.disclosureId) {
			if (this.#expanded) this.#updateImages();
			else if (this.#imageComponents.length) this.#clearImages();
			return;
		}

		// Explicit components, data-only presentation, then shared themed fallback.
		if (this.#toolName === "xcsh_api") {
			this.#contentBox.setBgFn(undefined);
			this.#contentBox.setPaddingX(0);
			this.#contentBox.clear();
			const options = {
				expanded: this.#expanded,
				isPartial: this.#isPartial,
				selected: this.#disclosureSelected,
				shortcut: this.#disclosureShortcut,
			};
			this.#contentBox.addChild(
				this.#result
					? xcshApiToolRenderer.renderResult(this.#result, options, theme, this.#getCallArgsForRender())
					: xcshApiToolRenderer.renderCall(this.#getCallArgsForRender(), options, theme),
			);
			return;
		}

		if (this.#presentation && !this.#tool?.renderCall && !this.#tool?.renderResult) {
			// Data-only marketplace tools use the same thin frame and status chrome as XC-API.
			this.#contentBox.setBgFn(undefined);
			this.#contentBox.setPaddingX(0);
			this.#contentBox.clear();
			this.#contentBox.addChild({
				render: width => this.#framedPluginView(width),
				invalidate() {},
			});
		} else if (this.#tool && (this.#tool.renderCall || this.#tool.renderResult || this.#tool.presentation)) {
			const tool = this.#tool;
			const merged = Boolean((tool as { mergeCallAndResult?: boolean }).mergeCallAndResult);
			const inline = Boolean((tool as { inline?: boolean }).inline);
			this.#contentBox.setBgFn(inline ? undefined : bgFn);
			this.#contentBox.setPaddingX(0);
			this.#contentBox.clear();
			if (!this.#result || !merged) {
				const fallback = this.#callView();
				this.#contentBox.addChild(
					tool.renderCall
						? guardedComponent(
								() =>
									ensureInvalidate(tool.renderCall!(this.#getCallArgsForRender(), this.#renderState, theme)),
								fallback,
							)
						: fallback,
				);
			}
			if (this.#result) {
				const fallback = this.#resultView();
				this.#contentBox.addChild(
					tool.renderResult
						? guardedComponent(
								() =>
									ensureInvalidate(
										(tool.renderResult as (...args: any[]) => Component)(
											this.#result,
											this.#renderState,
											theme,
											this.#args,
										),
									),
								fallback,
							)
						: fallback,
				);
			}
		} else if (this.#toolName in toolRenderers) {
			// Built-in tools with renderers
			const renderer = toolRenderers[this.#toolName];

			// Clean up previous multi-file boxes
			for (const box of this.#multiFileBoxes) {
				this.removeChild(box);
			}
			this.#multiFileBoxes = [];

			// Check for multi-file edit results
			const perFileResults = this.#result?.details?.perFileResults as
				| Array<{ path: string; isError?: boolean }>
				| undefined;
			if (perFileResults && perFileResults.length > 1) {
				// Multi-file: render each file as its own Box (identical to separate tool calls)
				this.#contentBox.setBgFn(undefined);
				this.#contentBox.clear();

				const renderContext = this.#buildRenderContext();
				this.#renderState.renderContext = renderContext;

				for (let i = 0; i < perFileResults.length; i++) {
					const fileResult = perFileResults[i];
					if (i > 0) {
						const spacer = new Spacer(1);
						this.#multiFileBoxes.push(spacer);
						this.addChild(spacer);
					}
					const fileBgFn = fileResult.isError
						? (text: string) => theme.bg("toolErrorBg", text)
						: (text: string) => theme.bg("toolSuccessBg", text);
					const fileBox = new Box(1, 0, fileBgFn);
					try {
						const resultComponent = renderer.renderResult(
							{ content: [], details: fileResult, isError: fileResult.isError },
							this.#renderState,
							theme,
						);
						if (resultComponent) {
							fileBox.addChild(ensureInvalidate(resultComponent));
						}
					} catch (err) {
						logger.warn("Tool renderer failed", { tool: this.#toolName, error: String(err) });
					}
					this.#multiFileBoxes.push(fileBox);
					this.addChild(fileBox);
				}

				// Show pending indicator for remaining files
				const totalFiles = this.#args?.edits
					? new Set((this.#args.edits as any[]).map((e: any) => e?.path).filter(Boolean)).size
					: 0;
				const remaining = Math.max(0, totalFiles - perFileResults.length);
				if (remaining > 0 && this.#isPartial) {
					const pendingSpacer = new Spacer(1);
					this.#multiFileBoxes.push(pendingSpacer);
					this.addChild(pendingSpacer);
					const pendingBox = new Box(1, 0, (text: string) => theme.bg("toolPendingBg", text));
					const pendingText = renderStatusLine(
						{
							icon: "pending",
							title: "Edit",
							description: theme.fg("dim", `${remaining} more file${remaining > 1 ? "s" : ""} pending…`),
						},
						theme,
					);
					pendingBox.addChild(new Text(pendingText, 0, 0));
					this.#multiFileBoxes.push(pendingBox);
					this.addChild(pendingBox);
				}
			} else {
				// Single-file or no result: standard rendering
				// Inline renderers skip background styling; content sits flush with the gutter.
				this.#contentBox.setBgFn(renderer.inline ? undefined : bgFn);
				this.#contentBox.setPaddingX(0);
				this.#contentBox.clear();

				const shouldRenderCall = !this.#result || !renderer.mergeCallAndResult;
				if (shouldRenderCall) {
					// Render call component
					try {
						const callComponent = renderer.renderCall(this.#getCallArgsForRender(), this.#renderState, theme);
						if (callComponent) {
							this.#contentBox.addChild(ensureInvalidate(callComponent));
						}
					} catch (err) {
						logger.warn("Tool renderer failed", { tool: this.#toolName, error: String(err) });
						// Fall back to default on error
						this.#contentBox.addChild(new Text(theme.fg("toolTitle", theme.bold(this.#toolLabel)), 0, 0));
					}
				}

				// Render result component if we have a result
				if (this.#result) {
					try {
						// Build render context for tools that need extra state
						const renderContext = this.#buildRenderContext();
						this.#renderState.renderContext = renderContext;

						const resultComponent = renderer.renderResult(
							{
								content: this.#result.content as any,
								details: this.#result.details,
								isError: this.#result.isError,
							},
							this.#renderState,
							theme,
							this.#getCallArgsForRender(),
						);
						if (resultComponent) {
							this.#contentBox.addChild(ensureInvalidate(resultComponent));
						}
					} catch (err) {
						logger.warn("Tool renderer failed", { tool: this.#toolName, error: String(err) });
						// Fall back to showing raw output on error
						const output = this.#getTextOutput();
						if (output) {
							this.#contentBox.addChild(new Text(theme.fg("toolOutput", replaceTabs(output)), 0, 0));
						}
					}
				}
			}
		} else {
			// Other built-in tools: bg is set eagerly; text content is generated
			// lazily in render(width) so truncation respects the actual available width.
			this.#contentText.setCustomBgFn(bgFn);
		}

		this.#updateImages();
	}

	#clearImages(): void {
		for (const img of this.#imageComponents) {
			this.removeChild(img);
		}
		this.#imageComponents = [];
		for (const spacer of this.#imageSpacers) {
			this.removeChild(spacer);
		}
		this.#imageSpacers = [];
	}

	#updateImages(): void {
		this.#clearImages();
		if (this.#result) {
			const imageBlocks = this.#getAllImageBlocks();

			for (let i = 0; i < imageBlocks.length; i++) {
				const img = imageBlocks[i];
				if (img.data && img.mimeType) {
					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.#imageSpacers.push(spacer);
					const imageComponent = new Image(
						img.data,
						img.mimeType,
						{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
						{ ...resolveImageOptions(), disabled: () => !this.#showImages, filename: `Tool image ${i + 1}` },
					);
					this.#imageComponents.push(imageComponent);
					this.addChild(imageComponent);
				}
			}
		}
	}

	renderFoldedDetails(width: number): string[] {
		if (width < 1) return [];
		const indent = this.#toolName === "xcsh_quotas" || width < 3 ? "" : "  ";
		return this.#disclosureDetails(width - indent.length, this.#apiCard).map(line => indent + line);
	}

	activateSupportTableAction(action: SupportTableAction, open: (selection: SupportTicketSelection) => boolean): void {
		if (action.kind === "sort") {
			this.#supportSort = action.field;
		} else if (open(action.selection)) {
			this.#selectedSupportCase = action.selection.item.caseId;
		}
		this.#ui.requestRender();
	}

	#renderSupportResult(width: number): string[] | undefined {
		if (this.#toolName !== "xcsh_support" || !this.#tool || !(kPrepareSupportList in this.#tool)) return;
		const action = this.#args?.action ?? this.#result?.details?.action;
		const inline =
			["summarize", "overview", "open", "reply", "verify", "verify-quota"].includes(action) ||
			(action === "choose" && !!this.#result?.details?.analysis?.verification);
		if (action !== "list" && !inline) return;
		const details = this.#result?.details as SupportList | undefined;
		this.disclosureControl = undefined;
		this.disclosureDetailsStart = undefined;
		this.artifactLink = undefined;
		this.screenshotLinks = [];
		this.screenshotThumbnails = [];
		if (width < 1) return [];
		if (inline) {
			if (!this.#result || this.#isPartial) {
				const label =
					action === "summarize" || action === "overview"
						? "Preparing Support synopsis…"
						: action === "verify" || action === "verify-quota" || action === "choose"
							? "Verifying Support case…"
							: "Reading Support case…";
				return [truncateToWidth(label, width)];
			}
			return safeToolText(this.#getTextOutput())
				.split("\n")
				.flatMap(line => wrapTextWithAnsi(line, width));
		}
		if (!this.#result || this.#isPartial) return [truncateToWidth("Support tickets · Loading…", width)];
		if (this.#result.isError || details?.action !== "list" || !Array.isArray(details.cases))
			return wrapTextWithAnsi(safeToolText(this.#getTextOutput() || "Could not read support tickets."), width);
		const lines = wrapTextWithAnsi(theme.fg("toolTitle", safeToolText(supportListSummary(details))), width);
		if (details.partial)
			lines.push(...wrapTextWithAnsi(theme.fg("warning", "Partial results in the selected scope."), width));
		if (!details.cases.length) return lines;
		const items = this.#supportSort
			? details.cases.toSorted(supportCaseComparators[this.#supportSort])
			: details.cases;
		const table = supportTicketTable(items, details.filter, width, this.#supportSort);
		const headerRow = lines.length;
		lines.push(truncateToWidth(table.header.content, width));
		for (const cell of table.sortableCells) {
			this.supportTableActions.push({ kind: "sort", row: headerRow, ...cell });
		}
		for (const item of items) {
			if (item.caseId) {
				this.supportTableActions.push({
					kind: "ticket",
					row: lines.length,
					start: 0,
					end: width,
					selection: { tenant: details.tenant, item },
				});
			}
			const ticket = table.row(item, !!item.caseId && item.caseId === this.#selectedSupportCase);
			const fitted = truncateToWidth(ticket.content, width);
			lines.push(ticket.selected ? theme.selected(fitted) : fitted);
		}
		return lines;
	}

	#curatedDisclosure(pending: boolean): ReturnType<typeof blindfoldPresentation> | undefined {
		if (this.#incomplete) return undefined;
		if (this.#toolName === "xcsh_blindfold") {
			return blindfoldPresentation(this.#result ?? { content: [] }, pending, theme, this.#args);
		}
		if (this.#toolName === "bash" && !pending) {
			const help = bashHelpPresentation(this.#result?.details?.helpRoutes);
			if (help) return { ...help, failed: false, evidence: [] };
		}
	}

	#browserCaptureSummary(result: ToolCardResult, view?: PluginView) {
		const text = (value: unknown) =>
			typeof value === "string" ? safeToolText(value).replace(/\s+/g, " ").trim() : "";
		const details = result.details;
		if (this.#toolName === "chrome_console") {
			const page =
				details?.view === "home" ? "Home" : details?.view === "audit-logs" ? "Audit Logs" : text(view?.summary);
			return {
				title: ["Chrome Console", page].filter(Boolean).join(" · "),
				evidence: [text(details?.timeRange), text(details?.title)].filter(Boolean).join(" · "),
			};
		}
		const title = details?.action === "goto" ? text(details.result) : "";
		const url = text(details?.url);
		return { title: ["Browser", title].filter(Boolean).join(" · "), evidence: url };
	}

	#renderDisclosure(width: number): string[] {
		this.disclosureControl = undefined;
		this.disclosureDetailsStart = undefined;
		this.artifactLink = undefined;
		this.screenshotLinks = [];
		this.screenshotThumbnails = [];
		if (width < 1) return [];
		const detailIndent = this.#toolName === "xcsh_quotas" || width < 3 ? "" : "  ";
		const innerWidth = width - detailIndent.length;
		const pending = !this.#incomplete && (!this.#result || this.#isPartial);
		const curated = this.#curatedDisclosure(pending);
		if (curated) {
			const lines = [
				theme.fg(curated.failed ? "error" : pending ? "dim" : "toolTitle", truncateToWidth(curated.title, width)),
				...curated.summary.flatMap(line => wrapTextWithAnsi(line, width)),
			];
			if (curated.evidence.length) {
				this.#appendDisclosureControl(lines, width);
				this.disclosureDetailsStart = lines.length;
				if (this.#expanded) lines.push(...this.renderFoldedDetails(width));
			}
			return lines;
		}
		const result = this.#result;
		if (this.#toolName === TENANT_OVERVIEW_TOOL && !pending && !this.#incomplete && result) {
			return toolRenderers[TENANT_OVERVIEW_TOOL]
				.renderResult(result, { expanded: false, isPartial: false }, theme)
				.render(width);
		}
		if (this.#toolName === "xcsh_api" && !this.#apiCard) {
			try {
				this.#apiCard = xcshApiTranscriptView(this.#args, result, pending);
			} catch {
				// Older or malformed evidence still uses the safe transcript fallback.
			}
		}
		const api = this.#apiCard;
		const tlsReport =
			this.#toolName === TLS_AUDIT_NAME &&
			!pending &&
			!this.#incomplete &&
			!result?.isError &&
			tlsAuditReport(result?.details);
		const tlsCard = tlsReport && (tlsReport.inventory || hasNamedTlsConfigurationSummary(tlsReport));
		const iamCard =
			this.#toolName === "xcsh_iam" && !pending && !this.#incomplete && isIamToolReport(result?.details);
		if (this.#toolName === "xcsh_iam" && !pending && !this.#incomplete && result?.isError && !iamCard)
			return toolRenderers.xcsh_iam.renderResult(result, { expanded: false, isPartial: false }, theme).render(width);
		const view = tlsCard || iamCard ? undefined : this.#pluginDisclosureView(width, false);
		const context = this.#toolName === "xcsh_context" ? this.#contextDisclosure(false, width)[0] : undefined;
		const label = this.#disclosureSummary();
		const status = this.#incomplete
			? "incomplete"
			: pending
				? "running"
				: result?.isError
					? "failed"
					: result?.isWarning
						? "warning"
						: "complete";
		const tone =
			this.#incomplete || result?.isWarning || view?.warnings?.length
				? "warning"
				: pending
					? "dim"
					: result?.isError
						? "error"
						: "success";
		const suffix = ` · ${status}`;
		const complete = !pending && !this.#incomplete ? result : undefined;
		const captures = this.#readScreenshots?.() ?? [];
		const thumbnails = this.#expanded && showScreenshotThumbnails(this.#showImages);
		const browser =
			captures.length && complete && !complete.isError ? this.#browserCaptureSummary(complete, view) : undefined;
		const summaryText = (browser?.title ?? view?.summary ?? label).replace(/\s+/g, " ").trim() || label;
		const summaryLabel = truncateToWidth(summaryText, Math.max(1, width - visibleWidth(suffix)));
		const summary =
			(!this.#incomplete && (api?.summary(width, theme) || context)) ||
			(browser ? theme.fg("toolTitle", theme.bold(summaryLabel)) : summaryLabel) + theme.fg(tone, suffix);
		const quota = complete && quotaReportFromToolResult({ ...complete, toolName: this.#toolName });
		if (this.#toolName === "xcsh_quotas" && complete && !complete.isError && !quota) {
			const clarification = safeToolText(this.#getTextOutput()).trim();
			if (clarification) return clarification.split("\n").flatMap(line => wrapTextWithAnsi(line, width));
		}
		const quotaSummary = quota?.key
			? [
					quota.key,
					...(quota.rows[0]
						? quotaRowFields(quota.rows[0], true).map(([label, value]) => `${label} ${value}`)
						: ["Counter unavailable"]),
					...quotaDecision(quota),
				].join(" · ")
			: quota && (quota.checks ? quotaDecision(quota)[0] : quotaPressureSummary(quota.rows, true));

		const lines =
			tlsCard || iamCard
				? []
				: quota
					? [
							`Tenant quotas · ${quotaSummary}`,
							...(quota.completeness.startsWith("Complete") ? [] : [quota.completeness]),
						].flatMap(text => wrapTextWithAnsi(safeToolText(text).replaceAll(" · ", theme.sep.dot), width))
					: [truncateToWidth(summary, width)];
		if (!pending && !this.#incomplete && api) lines.push(...api.preview(width));
		const namedLink = this.#consoleLinks?.named;
		if (namedLink && !this.#incomplete) lines.push(...this.#renderConsoleLink(namedLink, width, false));
		if (browser?.evidence) lines.push(detailIndent + theme.fg("text", truncateToWidth(browser.evidence, innerWidth)));
		let galleryLinkShown = false;
		for (const capture of captures) {
			if (capture.path !== undefined && !this.#expanded && galleryLinkShown) continue;
			const label =
				capture.path !== undefined && !this.#expanded
					? "Open gallery"
					: (this.#screenshotCaption?.(capture) ??
						browserScreenshotLabel(capture, this.#toolName, result?.details));
			if (capture.path === undefined) {
				const reason = capture.error === "settle" ? "requested page did not render" : "could not save";
				lines.push(
					...wrapTextWithAnsi(theme.fg("warning", `${label} unavailable · ${reason}`), innerWidth).map(
						line => detailIndent + line,
					),
				);
			} else {
				galleryLinkShown = true;
				const text = truncateToWidth(innerWidth >= visibleWidth(label) + 2 ? `[${label}]` : label, innerWidth);
				this.screenshotLinks.push({
					href: browserScreenshotHref(capture),
					row: lines.length,
					start: detailIndent.length,
					end: detailIndent.length + visibleWidth(text),
				});
				lines.push(detailIndent + theme.fg("accent", theme.underline(text)));
				if (thumbnails) {
					const rows = 4;
					this.screenshotThumbnails.push({
						row: lines.length,
						rows,
						col: detailIndent.length,
						href: browserScreenshotHref(capture),
						render: () => {
							let thumbnail = this.#thumbnails.get(capture);
							if (!thumbnail) {
								thumbnail = new ScreenshotThumbnail(this.#cwd, capture, rows, 24, () =>
									this.#ui.requestRender(),
								);
								this.#thumbnails.set(capture, thumbnail);
							}
							return thumbnail.render(innerWidth);
						},
					});
					lines.push(...Array<string>(rows).fill(""));
				}
			}
		}
		this.#appendDisclosureControl(lines, width);
		for (const warning of view?.warnings ?? []) lines.push(...wrapTextWithAnsi(theme.fg("warning", warning), width));
		this.disclosureDetailsStart = lines.length;
		const id = (result?.details?.meta as OutputMeta | undefined)?.truncation?.artifactId;
		const href =
			result?.details?.securityEvents?.artifactUrl ?? (id && /^\d+$/.test(id) ? `artifact://${id}` : undefined);
		if (this.#expanded && !pending && !this.#incomplete && href) {
			const label = truncateToWidth("Full output", innerWidth);
			const start = detailIndent.length;
			this.artifactLink = { href, row: lines.length, start, end: start + visibleWidth(label) };
			lines.push(detailIndent + theme.fg("accent", theme.underline(label)));
		}

		if (tlsCard) {
			for (const line of this.#framedPluginView(width)) lines.push(line);
		} else if (iamCard && result) {
			const options = { expanded: this.#expanded, isPartial: false };
			lines.push(...toolRenderers.xcsh_iam.renderResult(result, options, theme).render(width));
		} else if (this.#expanded) {
			for (const line of this.#disclosureDetails(innerWidth, api)) lines.push(detailIndent + line);
			for (const image of this.#imageComponents) lines.push(...image.render(width));
		}
		return lines;
	}

	#appendDisclosureControl(lines: string[], width: number): void {
		const arrow = this.#expanded ? theme.nav.collapse : theme.nav.expand;
		const hint = this.#disclosureShortcut ? ` (${this.#disclosureShortcut})` : "";
		const arrowWidth = visibleWidth(arrow);
		const control = width === arrowWidth ? arrow : `${arrow} ${this.#expanded ? "Hide" : "Show"} details${hint}`;
		if (arrowWidth <= width) this.disclosureControl = { row: lines.length, start: 0, end: arrowWidth };
		lines.push(truncateToWidth(theme.fg(this.#disclosureSelected ? "accent" : "dim", control), width));
	}

	#disclosureSummary(): string {
		const summary = this.#result?.details?.summary;
		if (this.#toolName === DOMAIN_CHALLENGE_TOOL && typeof summary === "string") return safeToolText(summary);
		const args = this.#args;
		const target =
			this.#toolName === "xcsh_quotas"
				? (args?.key ?? this.#result?.details?.key)
				: (args?.path ?? args?.file_path ?? args?.url ?? args?.pattern ?? args?.query ?? args?.command);
		const label = safeToolText(this.#toolLabel);
		if (typeof target === "string" && target) return [label, safeToolText(target)].join(" ");
		return label;
	}

	#pluginDisclosureView(width: number, expanded: boolean, callOnly = false): PluginView | undefined {
		const descriptor = this.#presentation;
		if (!descriptor) return undefined;
		try {
			const options = { expanded, isPartial: this.#isPartial, width, spinnerFrame: this.#spinnerFrame };
			const args = structuredClone(this.#args);
			const view =
				!callOnly && this.#result && descriptor.result
					? descriptor.result(structuredClone(this.#result), options, args)
					: descriptor.call?.(args, options);
			return usablePluginView(view) ? safeToolView(view) : undefined;
		} catch {
			return undefined;
		}
	}

	#contextDisclosure(expanded: boolean, width: number): string[] {
		if (!this.#result) return [];
		try {
			const lines = toolRenderers.xcsh_context
				.renderResult(this.#result, { expanded, isPartial: this.#isPartial }, theme, this.#args)
				.render(width);
			return lines.map((line, index) => {
				const text = safeToolText(line);
				return index === 0 ? text.replace(/\s+\([^()]*(?:for details)\)$/, "") : text;
			});
		} catch {
			return [];
		}
	}

	#renderConsoleLink(link: ConsoleLink, width: number, copyable: boolean, row?: string): string[] {
		const action = link.type === "list" ? "Open Console list" : "Open in Console";
		const label = safeToolText(row ? `${row} · ${link.label} · ${action}` : action);
		const rendered = urlHyperlink(link.url, label);
		if (rendered !== label) return wrapTextWithAnsi(rendered, width);
		return copyable
			? wrapTextWithAnsi(
					`${label}
${link.url}`,
					width,
				)
			: [];
	}

	#disclosureDetails(width: number, api?: ReturnType<typeof xcshApiTranscriptView>): string[] {
		const curated = this.#curatedDisclosure(!this.#result || this.#isPartial);
		if (curated) return curated.evidence.flatMap(line => wrapTextWithAnsi(line, width));
		const lines: string[] = [];
		const append = (text: string) => {
			for (const line of wrapTextWithAnsi(theme.fg("toolOutput", replaceTabs(text)), width)) lines.push(line);
		};
		if (this.#incomplete) append("Tool call did not complete");
		const result = this.#result;
		if (api) {
			try {
				for (const line of api.details(width, theme)) lines.push(line);
			} catch {
				for (const line of this.#retainedEvidence(width, true)) lines.push(line);
			}
		} else if (
			this.#toolName === "xcsh_quotas" &&
			Array.isArray(result?.details?.rows) &&
			result &&
			!result.isError
		) {
			lines.push(
				...xcshTenantQuotasRenderer
					.renderResult(result as Parameters<typeof xcshTenantQuotasRenderer.renderResult>[0])
					.render(width),
			);
		} else {
			const question = this.#toolName.startsWith("request_user_input")
				? questionToolRecap(
						this.#toolName,
						this.#args,
						this.#getTextOutput(),
						!result || this.#isPartial,
						!result?.isError,
					)
				: undefined;
			if (question)
				return lines.concat(new AnswerRecapComponent(question.recap, question.evidence, true).render(width));
			if (this.#toolName === "xcsh_context") lines.push(...this.#contextDisclosure(true, width).slice(1));
			let view = this.#pluginDisclosureView(width, true);
			if (view) {
				try {
					for (const line of new PluginViewComponent(() => view, true).render(width)) lines.push(line);
				} catch {
					view = undefined;
				}
			}
			for (const line of this.#retainedEvidence(
				width,
				view?.expandedEvidence !== "provided" || !view.sections?.length,
			))
				lines.push(line);
		}
		const links = this.#incomplete ? undefined : this.#consoleLinks;
		if (links) {
			if (links.named && urlHyperlink(links.named.url, "Console") === "Console")
				lines.push(...this.#renderConsoleLink(links.named, width, true));
			if (links.list) lines.push(...this.#renderConsoleLink(links.list, width, true));
			for (const { label, link } of links.rows) lines.push(...this.#renderConsoleLink(link, width, true, label));
		}
		const truncation = (result?.details?.meta as OutputMeta | undefined)?.truncation;
		const coverage =
			truncation &&
			Number.isFinite(truncation.totalLines) &&
			formatTruncationMetaNotice({ ...truncation, artifactId: undefined });
		if (coverage && !result?.content.some(block => block.text?.includes(coverage))) append(safeToolText(coverage));
		if (!coverage && result?.details?.truncation?.truncated === true) append("Only part of the output was retained.");
		return lines;
	}

	#retainedEvidence(width: number, includeResult: boolean): string[] {
		const result = this.#result;
		const sections: NonNullable<PluginView["sections"]>[number][] = [];
		const callView = this.#pluginDisclosureView(width, true, true);
		if (callView?.sections?.length) {
			sections.push(...callView.sections);
		} else if (this.#args !== undefined) {
			const args =
				this.#args && typeof this.#args === "object" && !Array.isArray(this.#args)
					? stripInternalArgs(this.#args)
					: this.#args;
			sections.push(...dataSections(safeToolValue(args), "Arguments"));
		}
		if (
			this.#toolName === "edit" &&
			!result &&
			!this.#incomplete &&
			typeof this.#args?.file === "string" &&
			Array.isArray(this.#args.steps)
		) {
			try {
				const preview = toolRenderers.edit
					.renderCall(this.#args, this.#renderState, theme)
					.render(width)
					.join("\n");
				if (preview) sections.push({ kind: "code", text: safeToolText(preview) });
			} catch {
				// The retained arguments are still available when the preview cannot be rendered.
			}
		}
		if (result && includeResult) {
			for (const block of result.content) {
				if (block.type === "text" && typeof block.text === "string")
					sections.push({ kind: "code", text: replaceTabs(safeToolText(block.text)) });
				else if (block.type !== "image")
					sections.push({ kind: "code", text: safeToolText(`${block.type} result`) });
			}
			const details = result.details;
			if (details && typeof details === "object" && !Array.isArray(details) && Array.isArray(details.images)) {
				const { images, ...rest } = details;
				if (Object.keys(rest).length) sections.push(...dataSections(safeToolValue(rest), "Details"));
			} else if (details !== undefined) {
				sections.push(...dataSections(safeToolValue(details), "Details"));
			}
		}
		const lines = new PluginViewComponent(() => ({ sections }), true).render(width);
		for (const image of this.#getAllImageBlocks()) {
			if (!image.data) lines.push(...wrapTextWithAnsi(imageFallback(image.mimeType ?? "image/unknown"), width));
		}
		return lines;
	}

	#getCallArgsForRender(): any {
		if (this.#toolName !== "edit") {
			return this.#args;
		}
		if (!this.#editDiffPreview || !("diff" in this.#editDiffPreview) || !this.#editDiffPreview.diff) {
			return this.#args;
		}
		return { ...(this.#args as Record<string, unknown>), previewDiff: this.#editDiffPreview.diff };
	}

	/**
	 * Build render context for tools that need extra state (bash, python, edit)
	 */
	#buildRenderContext(): Record<string, unknown> {
		const context: Record<string, unknown> = {};
		const normalizeTimeoutSeconds = (value: unknown, maxSeconds: number): number | undefined => {
			if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
			return Math.max(1, Math.min(maxSeconds, value));
		};

		if (this.#toolName === "bash") {
			// Bash needs render context even before a result exists. The renderer uses the pending-call args
			// plus this context to keep the inline command preview visible while tool-call JSON is still streaming.
			if (this.#result) {
				// Pass raw output and expanded state - renderer handles width-aware truncation
				const output = this.#getTextOutput().trimEnd();
				context.output = output;
			}
			context.expanded = this.#expanded;
			context.previewLines = BASH_DEFAULT_PREVIEW_LINES;
			context.timeout = normalizeTimeoutSeconds(this.#args?.timeout, 3600);
		} else if (this.#toolName === "python" && this.#result) {
			const output = this.#getTextOutput().trimEnd();
			context.output = output;
			context.expanded = this.#expanded;
			context.previewLines = PYTHON_DEFAULT_PREVIEW_LINES;
			context.timeout = normalizeTimeoutSeconds(this.#args?.timeout, 600);
		} else if (this.#toolName === "edit") {
			// Edit needs diff preview and renderDiff function
			context.editDiffPreview = this.#editDiffPreview;
			context.renderDiff = renderDiff;
		}

		return context;
	}

	#getTextOutput(): string {
		if (!this.#result) return "";

		const textBlocks = this.#result.content?.filter((c: any) => c.type === "text") || [];
		const imageBlocks = this.#getAllImageBlocks().filter(image => !image.data);

		let output = textBlocks
			.map((c: any) => {
				return sanitizeWithImagePassthrough(c.text || "", sanitizeText);
			})
			.join("\n");

		if (imageBlocks.length > 0) {
			const imageIndicators = imageBlocks
				.map((img: any) => {
					const dims = img.data ? (getImageDimensions(img.data, img.mimeType) ?? undefined) : undefined;
					return imageFallback(img.mimeType, dims);
				})
				.join("\n");
			output = output ? `${output}\n${imageIndicators}` : imageIndicators;
		}

		return output;
	}

	#callView(): Component {
		const args =
			!this.#expanded && this.#args && typeof this.#args === "object" && !Array.isArray(this.#args)
				? stripInternalArgs(this.#args)
				: this.#args;
		const fallback = new PluginViewComponent(
			() => ({
				summary: renderStatusLine({ icon: this.#isPartial ? "pending" : undefined, title: this.#toolLabel }, theme),
				sections: dataSections(args, this.#expanded ? "Args" : undefined),
			}),
			this.#expanded,
		);
		const descriptor = this.#presentation;
		return descriptor?.call
			? guardedComponent(
					() =>
						new PluginViewComponent(
							width =>
								descriptor.call!(structuredClone(args), {
									expanded: this.#expanded,
									isPartial: this.#isPartial,
									width,
									spinnerFrame: this.#spinnerFrame,
								}),
							this.#expanded,
							false,
							fallback,
						),
					fallback,
				)
			: fallback;
	}

	#resultView(): Component {
		return {
			invalidate() {},
			render: width => this.#renderResultSections(width).flatMap(section => section.lines),
		};
	}

	#renderResultSections(width: number, framed = false): OutputBlockSection[] {
		const result = this.#result!;
		const descriptor = this.#presentation;
		const complete = Boolean(result.isError);
		let view: PluginView | undefined;
		let sections: OutputBlockSection[] | undefined;
		if (descriptor?.result) {
			try {
				const candidate = descriptor.result(
					structuredClone(result),
					{
						expanded: this.#expanded,
						isPartial: this.#isPartial,
						width,
						spinnerFrame: this.#spinnerFrame,
					},
					structuredClone(this.#args),
				);
				if (usablePluginView(candidate)) {
					const rendered = new PluginViewComponent(() => candidate, this.#expanded, complete).renderSections(
						width,
						framed,
					);
					if (rendered.some(section => section.lines.some(line => visibleWidth(sanitizeText(line).trim()) > 0))) {
						view = candidate;
						sections = rendered;
					}
				}
			} catch {
				/* Output must survive adapter and renderer failures. */
			}
		}
		const fallback = () =>
			new PluginViewComponent(() => fallbackResultView(result), this.#expanded, complete).render(width);
		sections ??= [{ lines: fallback() }];
		const lines = sections[sections.length - 1]!.lines;
		// Retain every source field, argument, error and advisory for transcript inspection.
		if (this.#expanded && view?.expandedEvidence !== "provided") {
			if (view) lines.push(...fallback());
			if (result.details !== undefined) {
				lines.push(
					...new PluginViewComponent(() => ({ sections: dataSections(result.details, "Details") }), true).render(
						width,
					),
				);
			}
		}
		const hidden = view?.hasHiddenDetails;
		if (!this.disclosureId && !this.#expanded && hidden !== false && view?.showExpandHint !== false) {
			const action = "app.tools.expand";
			const key = hidden && getKeybindings().getDefinition(action) ? editorKey(action) : "Ctrl+O";
			if (key) lines.push(formatExpandHint(theme, false, true, `(${key} for details)`));
		}
		return sections;
	}

	/** Render tables at the frame's inner width so borders never wrap a preformatted row. */
	#framedPluginView(width: number): string[] {
		if (
			this.#toolName === WAF_SIGNATURE_TOOL_NAME &&
			!this.#result?.isError &&
			hasSingleSignatureTable(this.#result?.details)
		)
			return this.#renderResultSections(width).flatMap(section => section.lines);
		const innerWidth = Math.max(1, width - 3);
		const pending = !this.#result || this.#isPartial;
		const isError = Boolean(this.#result?.isError);
		const sections: OutputBlockSection[] = [];
		if (
			!this.#result ||
			(this.#expanded && this.#args !== undefined && (this.#toolName !== WAF_SIGNATURE_TOOL_NAME || isError))
		) {
			const callLines = this.#callView().render(innerWidth);
			// The shared header already carries the tool label. Keep domain summaries in the body.
			if (!this.#presentation?.call || Bun.stripANSI(callLines[0] ?? "").trim() === this.#toolLabel)
				callLines.shift();
			if (callLines.length)
				sections.push({ label: this.#result ? theme.fg("toolTitle", "Arguments") : undefined, lines: callLines });
		}
		if (this.#result) sections.push(...this.#renderResultSections(innerWidth, true));
		return renderOutputBlock(
			{
				header: renderStatusLine(
					{
						title: this.#toolLabel,
						icon: pending ? "pending" : undefined,
						spinnerFrame: this.#spinnerFrame,
						badge: {
							label: pending ? "running" : isError ? "failed" : "complete",
							color: pending ? "dim" : isError ? "error" : "success",
						},
					},
					theme,
				),
				state: pending ? "pending" : isError ? "error" : "success",
				sections,
				width,
				borderColor: isError ? undefined : F5_TOOL_BORDER_COLOR,
			},
			theme,
		);
	}

	/** Shared fallback is measured after the Text component's padding is removed. */
	#formatToolExecution(width = 80): string {
		return this.#framedPluginView(Math.max(1, width - 2)).join("\n");
	}
}
