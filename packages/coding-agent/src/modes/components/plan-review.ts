import { Container, type SgrMouseEvent, type TUI, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { PLAN_ACTIONS, type PlanAction } from "../../shared-interactions/conversation-plan";
import { theme } from "../theme/theme";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorRow,
} from "./selector-frame";

export class PlanReviewComponent extends Container {
	#selected = 0;
	#closed = false;
	#hitRows = new Map<number, number>();
	readonly #actions: { id: PlanAction; label: string; description: string }[];

	constructor(
		private readonly tui: TUI,
		percent: number | null | undefined,
		private readonly onResult: (action: PlanAction | undefined) => void,
		private readonly onDispose: () => void,
	) {
		super();
		const freshDescription =
			typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100
				? `Start a fresh thread (current context: ${Math.round(percent)}% used)`
				: undefined;
		this.#actions = PLAN_ACTIONS.map(action => ({
			...action,
			description: (action.id === "fresh" ? freshDescription : undefined) ?? action.description.replace(/\.$/, ""),
		}));
	}

	override render(width: number): string[] {
		const inner = selectorFrameContentWidth(width);
		const labelWidth = Math.max(...this.#actions.map(action => visibleWidth(action.label)));
		const descriptionWidth = Math.max(...this.#actions.map(action => visibleWidth(action.description)));
		const inline = labelWidth + descriptionWidth + 4 <= inner;
		const textWidth = Math.max(1, inner - 2);
		const indent = inner > 2 ? "  " : "";
		const body = [];
		const headings: string[] = [];
		let selectedBodyIndex = 0;

		for (const [index, action] of this.#actions.entries()) {
			const selected = index === this.#selected;
			const label = wrapTextWithAnsi(action.label, textWidth);
			headings.push(label[0]);
			if (selected) selectedBodyIndex = body.length;
			if (inline) {
				body.push(
					selectorRow(
						[action.label, theme.fg("muted", action.description)],
						[labelWidth, descriptionWidth],
						selected,
					),
				);
				continue;
			}
			body.push(
				selectorRow([label[0]], [textWidth], selected),
				...label.slice(1).map(part => selectorCompactRow(indent + part, selected)),
			);
			if (selected) {
				body.push(
					...wrapTextWithAnsi(action.description, textWidth).map(part =>
						selectorCompactRow(theme.fg("muted", indent + part)),
					),
				);
			}
		}

		const move = `${selectorKeys("up")}/${selectorKeys("down")}: move`;
		const select = `${selectorKeys("confirm")}: select`;
		const close = selectorCancelHint("close");
		const navigation = [move, select].join(" · ");
		const controls = [navigation, close].join(" · ");
		const footer =
			visibleWidth(controls) <= inner
				? [controls]
				: visibleWidth(navigation) <= inner
					? [navigation, close]
					: [move, select, close];

		const lines = selectorFrame(width, this.tui.terminal.rows, "Implement this plan?", "", [], body, [], footer, {
			selectedBodyIndex,
		});
		this.#hitRows.clear();
		let start = 3;
		for (const [index, heading] of headings.entries()) {
			const row = lines.findIndex((line, position) => position >= start && Bun.stripANSI(line).includes(heading));
			if (row < 0) continue;
			this.#hitRows.set(row, index);
			start = row + 1;
		}
		return lines;
	}

	#move(offset: number): void {
		this.#selected = Math.max(0, Math.min(this.#actions.length - 1, this.#selected + offset));
	}

	routeMouse(event: SgrMouseEvent, row: number): void {
		if (this.#closed || event.release) return;
		if (event.wheel !== null) {
			this.#move(Math.sign(event.wheel));
			return;
		}
		const index = this.#hitRows.get(row);
		if (event.leftClick && index !== undefined) this.onResult(this.#actions[index].id);
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		if (matchesSelectorKey(data, "cancel")) this.onResult(undefined);
		else if (matchesSelectorKey(data, "confirm")) this.onResult(this.#actions[this.#selected].id);
		else if (matchesSelectorKey(data, "up")) this.#move(-1);
		else if (matchesSelectorKey(data, "down")) this.#move(1);
		else if (matchesSelectorKey(data, "pageUp")) this.#move(-this.#actions.length);
		else if (matchesSelectorKey(data, "pageDown")) this.#move(this.#actions.length);
	}

	dispose(): void {
		this.#closed = true;
		this.onDispose();
	}
}
