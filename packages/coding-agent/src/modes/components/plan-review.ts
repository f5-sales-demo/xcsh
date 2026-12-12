import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import { getModelEffectiveContextWindow, type Model } from "@f5-sales-demo/pi-ai";
import {
	Container,
	isKeyRepeat,
	matchesKey,
	type SgrMouseEvent,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { calculateContextTokens } from "../../session/compaction/compaction";
import { PLAN_ACTIONS, type PlanAction } from "../../shared-interactions/conversation-plan";
import { theme } from "../theme/theme";
import { matchesSelectorKey } from "./selector-frame";

const SHORTCUTS = ["1", "2", "3"] as const;
const CONTEXT_BASELINE = 12_000;

/** Use the latest provider count for a known window and accumulated usage otherwise. */
export function getPlanReviewContext(
	messages: readonly AgentMessage[],
	model: Model | undefined,
): { tokens: number; contextWindow: number } {
	const contextWindow = model ? getModelEffectiveContextWindow(model) : 0;
	let tokens = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") continue;
		const usage = message.usage ? calculateContextTokens(message.usage) : 0;
		if (contextWindow) return { tokens: usage, contextWindow };
		tokens += usage;
	}
	return { tokens, contextWindow };
}

function compactTokens(tokens: number): string {
	for (const [scale, suffix] of [
		[1e12, "T"],
		[1e9, "B"],
		[1e6, "M"],
		[1e3, "K"],
	] as const) {
		if (tokens < (scale === 1e3 ? scale : scale * 0.9995)) continue;
		const scaled = tokens / scale;
		return Number(scaled.toFixed(scaled < 10 ? 2 : scaled < 100 ? 1 : 0)) + suffix;
	}
	return String(tokens);
}

function contextUsageLabel({ tokens, contextWindow }: { tokens: number; contextWindow: number }): string | undefined {
	if (!Number.isFinite(tokens) || tokens <= 0) return;
	if (!contextWindow) return `${compactTokens(tokens)} used`;
	const capacity = contextWindow - CONTEXT_BASELINE;
	const remaining = capacity - Math.max(0, tokens - CONTEXT_BASELINE);
	const used = capacity <= 0 ? 100 : 100 - Math.round((100 * Math.max(0, remaining)) / capacity);
	if (used > 0) return `${used}% used`;
}

export class PlanReviewComponent extends Container {
	#selected = 0;
	#closed = false;
	#hitRows = new Map<number, number>();
	readonly #descriptions: string[];

	constructor(
		private readonly tui: TUI,
		context: { tokens: number; contextWindow: number },
		private readonly onResult: (action: PlanAction | undefined) => void,
		private readonly onDispose: () => void,
	) {
		super();
		const usage = contextUsageLabel(context);
		this.#descriptions = PLAN_ACTIONS.map(action =>
			action.id === "fresh" && usage
				? `Start a fresh thread (current context: ${usage})`
				: action.description.replace(/\.$/, ""),
		);
	}

	override render(width: number): string[] {
		const padding = width >= 24 ? 2 : 0;
		const available = Math.max(1, width - padding);
		const title = " ".repeat(padding) + theme.bold(truncateToWidth("Implement this plan?", available));
		const footer = wrapTextWithAnsi("enter select · esc back", available).map(
			line => " ".repeat(padding) + theme.fg("dim", line),
		);
		const prefixWidth = 5;
		const gap = 2;
		const longestLabel = Math.max(...PLAN_ACTIONS.map(action => visibleWidth(action.label)));
		const columns = available >= 34;
		const labelWidth = Math.max(1, Math.min(longestLabel, available - prefixWidth - (columns ? gap + 14 : 0)));
		const rowContentWidth = width - prefixWidth;
		const descriptionWidth = columns ? rowContentWidth - labelWidth - gap : rowContentWidth;
		const rows = PLAN_ACTIONS.flatMap((action, index) => {
			const selected = this.#selected === index;
			const prefix = `${selected ? "›" : " "} ${index + 1}. `;
			const labels = wrapTextWithAnsi(action.label, labelWidth);
			const descriptions = wrapTextWithAnsi(this.#descriptions[index], Math.max(1, descriptionWidth));
			const count = columns ? Math.max(labels.length, descriptions.length) : labels.length + descriptions.length;
			return Array.from({ length: count }, (_, line) => {
				const label = labels[line] ?? "";
				const description = columns ? descriptions[line] : descriptions[line - labels.length];
				const leading = (line === 0 ? prefix : " ".repeat(prefixWidth)) + label;
				const spaces = columns && description ? " ".repeat(labelWidth - visibleWidth(label) + gap) : "";
				const text = selected ? theme.fg("accent", leading) : leading;
				const detail = description ? theme.fg(selected ? "accent" : "dim", description) : "";
				return { index, text: truncateToWidth(text + spaces + detail, width) };
			});
		});

		const header = [title, "", ""];
		const capacity = Math.max(1, this.tui.terminal.rows - header.length - footer.length - 1);
		const selectedRow = rows.findIndex(row => row.index === this.#selected);
		const start = Math.min(selectedRow, Math.max(0, rows.length - capacity));
		const visible = rows.length <= capacity ? rows : rows.slice(start, start + capacity);
		this.#hitRows.clear();
		for (const [offset, row] of visible.entries()) this.#hitRows.set(header.length + offset, row.index);
		return [...header, ...visible.map(row => row.text), "", ...footer];
	}

	#move(offset: number): void {
		this.#selected = (this.#selected + offset + PLAN_ACTIONS.length) % PLAN_ACTIONS.length;
	}

	routeMouse(event: SgrMouseEvent, row: number): void {
		if (this.#closed || event.release) return;
		if (event.wheel !== null) {
			this.#move(Math.sign(event.wheel));
			return;
		}
		const index = this.#hitRows.get(row);
		if (event.leftClick && index !== undefined) this.onResult(PLAN_ACTIONS[index].id);
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		if (matchesSelectorKey(data, "cancel") || matchesKey(data, "ctrl+c")) this.onResult(undefined);
		else if (matchesSelectorKey(data, "up")) this.#move(-1);
		else if (matchesSelectorKey(data, "down")) this.#move(1);
		else if (matchesSelectorKey(data, "pageUp")) this.#selected = 0;
		else if (matchesSelectorKey(data, "pageDown")) this.#selected = PLAN_ACTIONS.length - 1;
		else if (!isKeyRepeat(data)) {
			const index = matchesSelectorKey(data, "confirm")
				? this.#selected
				: SHORTCUTS.findIndex(key => matchesKey(data, key));
			if (index >= 0) this.onResult(PLAN_ACTIONS[index].id);
		}
	}

	dispose(): void {
		this.#closed = true;
		this.onDispose();
	}
}
