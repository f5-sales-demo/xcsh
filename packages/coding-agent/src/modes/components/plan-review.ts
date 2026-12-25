import {
	Container,
	isKeyRepeat,
	matchesKey,
	type SgrMouseEvent,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import type { ContextUsage } from "../../extensibility/extensions/types";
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
const LABELS = {
	implement: "Implement here",
	fresh: "Implement in a fresh thread",
	stay: "Stay in Plan mode",
} satisfies Record<PlanAction, string>;

export class PlanReviewComponent extends Container {
	readonly inlineMouseTracking = true;
	#selected = 0;
	#closed = false;
	#hitRows = new Map<number, PlanAction>();
	readonly #usage?: string;

	constructor(
		private readonly tui: TUI,
		context: ContextUsage | undefined,
		private readonly onResult: (action: PlanAction | undefined) => void,
		private readonly onDispose: () => void,
	) {
		super();
		if (context?.percent != null && context.percent > 0) {
			const route = context.limitingRoute?.model;
			this.#usage = `${Math.round(context.percent)}% used${route ? ` on ${route}` : ""}`;
		}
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
