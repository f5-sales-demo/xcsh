import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import { getModelEffectiveContextWindow, type Model } from "@f5-sales-demo/pi-ai";
import {
	Container,
	isKeyRepeat,
	matchesKey,
	type SgrMouseEvent,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { calculateContextTokens } from "../../session/compaction/compaction";
import { PLAN_ACTIONS, type PlanAction } from "../../shared-interactions/conversation-plan";
import { theme } from "../theme/theme";
import { matchesAppInterrupt } from "../utils/keybinding-matchers";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
} from "./selector-frame";

const SHORTCUTS = ["1", "2", "3"] as const;
const CONTEXT_BASELINE = 12_000;
const LABELS = {
	implement: "Implement here",
	fresh: "Implement in a fresh thread",
	stay: "Stay in Plan mode",
} satisfies Record<PlanAction, string>;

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
	readonly inlineMouseTracking = true;
	#selected = 0;
	#closed = false;
	#hitRows = new Map<number, PlanAction>();
	readonly #usage?: string;

	constructor(
		private readonly tui: TUI,
		context: { tokens: number; contextWindow: number },
		private readonly onResult: (action: PlanAction | undefined) => void,
		private readonly onDispose: () => void,
	) {
		super();
		this.#usage = contextUsageLabel(context);
	}

	override render(width: number): string[] {
		const inner = selectorFrameContentWidth(width);
		const cursorWidth = visibleWidth(theme.nav.cursor);
		const prefixWidth = cursorWidth + 4;
		const gap = 2;
		const labelWidth = Math.max(...Object.values(LABELS).map(visibleWidth));
		const context = this.#usage ? `Current context: ${this.#usage}` : "";
		const details = { implement: "Switch to Default mode", fresh: context, stay: "" };
		const detailWidth = Math.max(...Object.values(details).map(visibleWidth));
		const columns = prefixWidth + labelWidth + gap + detailWidth <= inner;
		const available = Math.max(1, inner - prefixWidth);
		const indent = " ".repeat(prefixWidth);
		const rows = PLAN_ACTIONS.flatMap(({ id }, index) => {
			const selected = this.#selected === index;
			const prefix = `${selected ? theme.nav.cursor : " ".repeat(cursorWidth)} ${SHORTCUTS[index]}. `;
			const labels = wrapTextWithAnsi(LABELS[id], available).map(
				(label, row) => (row === 0 ? prefix : indent) + label,
			);
			const detail = details[id];
			const paint = (text: string) => theme.fg(selected ? "text" : "muted", text);
			if (detail && columns) {
				const padding = prefixWidth + labelWidth + gap - visibleWidth(labels[0]);
				labels[0] += " ".repeat(padding) + paint(detail);
			} else if (detail) {
				labels.push(...wrapTextWithAnsi(detail, available).map(line => indent + paint(line)));
			}
			return labels.map(content => ({ id, selected, content }));
		});

		const selectedId = PLAN_ACTIONS[this.#selected].id;
		const footer = [
			`${selectorKeys("up")}/${selectorKeys("down")} move`,
			`${selectorKeys("confirm")} select`,
			selectorCancelHint(),
		].join(" · ");
		this.#hitRows.clear();
		return selectorFrame(
			width,
			this.tui.terminal.rows || 24,
			"Implement this plan?",
			"",
			[],
			rows.map(({ content, selected }) => selectorCompactRow(content, selected)),
			[],
			[footer],
			{
				selectedBodyEndIndex: rows.findLastIndex(row => row.id === selectedId),
				onBodyLine: (frameRow, sourceIndex) => this.#hitRows.set(frameRow, rows[sourceIndex].id),
			},
		);
	}

	#move(offset: number): void {
		this.#selected = (this.#selected + offset + PLAN_ACTIONS.length) % PLAN_ACTIONS.length;
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (this.#closed || event.release || col >= Math.min(100, this.tui.terminal.columns)) return;
		if (event.wheel !== null) {
			this.#move(Math.sign(event.wheel));
			return;
		}
		const action = this.#hitRows.get(row);
		if (event.leftClick && action) this.onResult(action);
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		if (matchesSelectorKey(data, "cancel") || matchesAppInterrupt(data) || matchesKey(data, "ctrl+c"))
			this.onResult(undefined);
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
