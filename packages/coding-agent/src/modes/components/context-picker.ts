import { Container, getKeybindings, Input, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { formatKeyHints } from "../../config/keybindings";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import {
	type ContextChoice,
	type ContextTarget,
	contextProfileScope,
	contextSelectionCommands,
	contextSelector,
} from "../../services/xcsh-context";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorProse,
} from "./selector-frame";

export interface ContextPickerChoice extends ContextChoice {
	scope?: Extract<XcTenantScope, { kind: "managed" }>;
}

export type ContextPickerResult =
	| { target: ContextTarget; action: "activate" | "actions"; scope?: XcTenantScope; origin?: string }
	| { action: "create" | "manage" };
const identity = (target: ContextTarget) => target.name;
const choiceIdentity = (choice: ContextPickerChoice) =>
	choice.scope ? `${identity(choice.target)}:${choice.scope.tenantId}` : identity(choice.target);
const clean = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, "");

export function contextActionsKey(): string {
	const keys = getKeybindings();
	return keys.getDefinition("app.context.actions") ? formatKeyHints(keys.getKeys("app.context.actions")) : "Ctrl+O";
}

export interface ContextPickerState {
	search: string;
	selected: string;
}

export class ContextPicker extends Container {
	#search = new Input();
	#selected = "";
	#pageSize = 5;
	#detailOffset = 0;
	#detailLength = 0;
	#detailCapacity = 2;
	#suggestedTarget?: ContextTarget;
	constructor(
		private choices: ContextPickerChoice[],
		private active: ContextTarget | null,
		private done: (value?: ContextPickerResult) => void,
		private rows: () => number = () => process.stdout.rows || 24,
		state?: ContextPickerState,
		private readonly directoryWarnings: string[] = [],
		private readonly activeManagedTenantId?: string,
	) {
		super();
		if (state) this.#search.setValue(state.search);
		const current =
			active &&
			choices.find(
				choice =>
					identity(choice.target) === identity(active) && choice.scope?.tenantId === this.activeManagedTenantId,
			);
		this.#selected =
			state?.selected ?? (current ? choiceIdentity(current) : choices[0] ? choiceIdentity(choices[0]) : "create");
	}
	get state(): ContextPickerState {
		return { search: this.#search.getValue(), selected: this.#selected };
	}
	setSuggestedTarget(target: ContextTarget | undefined): void {
		this.#suggestedTarget = target;
	}
	refresh(choices: ContextPickerChoice[]): void {
		this.choices = choices;
		this.#ensureSelection();
	}
	#filtered(): ContextPickerChoice[] {
		const query = this.#search.getValue().toLowerCase();
		return this.choices.filter(choice =>
			[
				choice.context ? contextSelector(choice.context) : choice.target.name,
				choice.context?.apiUrl ?? "",
				choice.scope?.routeName ?? "",
			].some(value => value.toLowerCase().includes(query)),
		);
	}
	#ids(): string[] {
		return [
			...this.#filtered().map(choiceIdentity),
			"create",
			"manage",
			...(this.#search.getValue() ? ["clear"] : []),
		];
	}
	#ensureSelection(): void {
		const ids = this.#ids();
		if (!ids.includes(this.#selected)) this.#selected = ids[0];
	}
	override render(width: number): string[] {
		this.#ensureSelection();
		const filtered = this.#filtered();
		const selected = filtered.find(choice => choiceIdentity(choice) === this.#selected);
		const unique = [...new Map(this.choices.map(choice => [choice.target.name, choice])).values()];
		const commands = new Map(contextSelectionCommands({ choices: unique }).map(entry => [entry.target.name, entry]));
		this.#pageSize = Math.max(1, this.rows() - 14);
		const body = [
			selectorProse(`Search: ${clean(this.#search.getValue())}`),
			...this.directoryWarnings.map(message => selectorProse(clean(message))),
			...filtered.map(choice => {
				const active =
					this.active &&
					identity(this.active) === identity(choice.target) &&
					this.activeManagedTenantId === choice.scope?.tenantId;
				const suggested = this.#suggestedTarget && identity(this.#suggestedTarget) === identity(choice.target);
				const connection = choice.context ? contextProfileScope(choice.context) : choice.target.name;
				const command = commands.get(choice.target.name);
				const collision = command?.needsId ? ` · ${command.context.apiUrl} · ${command.idPrefix}` : "";
				const label = `${clean(choice.scope ? `${choice.scope.routeName} · ${connection}` : connection)}${collision}${active ? " · active" : ""}${suggested ? " · From an earlier session" : ""}${choice.error ? " · unavailable" : ""}${choice.duplicates?.length ? " · duplicate credentials" : ""}`;
				return selectorCompactRow(label, choiceIdentity(choice) === this.#selected, label);
			}),
			...(!filtered.length && this.#search.getValue() ? [selectorProse("No matches")] : []),
			...["Create profile", "Manage profiles", ...(this.#search.getValue() ? ["Clear search"] : [])].map(
				(label, index) => selectorCompactRow(label, ["create", "manage", "clear"][index] === this.#selected),
			),
		];
		const details = wrapTextWithAnsi(
			(selected?.error
				? [clean(selected.error), selected.file && `Check the profile file: ${clean(selected.file)}`]
						.filter(Boolean)
						.join("\n")
				: "") ||
				(selected?.context
					? `${clean(selected.context.apiUrl)}${selected.context.delegatedAccess ? " · Managed tenants available" : ""}${selected.scope ? ` · ${selected.scope.routeName}` : ""}`
					: ""),
			selectorFrameContentWidth(width),
		);
		this.#detailCapacity = Math.max(2, Math.floor(this.rows() / 5));
		this.#detailLength = details.length;
		this.#detailOffset = Math.min(this.#detailOffset, Math.max(0, details.length - this.#detailCapacity));
		return selectorFrame(
			width,
			this.rows(),
			"Choose a profile",
			"",
			[],
			body,
			details.slice(this.#detailOffset, this.#detailOffset + this.#detailCapacity),
			[
				`${selectorKeys("up")}/${selectorKeys("down")}: navigate` +
					(selected?.error ? "" : ` · ${selectorKeys("confirm")}: select`),
				...(selected && !selected.error ? [`${contextActionsKey()}: actions`] : []),
				...(details.length > this.#detailCapacity ? ["Ctrl+N/Ctrl+P: endpoint details"] : []),
				selectorCancelHint("close"),
			],
			{
				stickyBodyRows: 1 + this.directoryWarnings.length,
				selectedBodyIndex: body.findIndex(row => row.kind === "compact-row" && row.selected),
				minimumDetailRows: 2,
			},
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) {
			this.done();
			return;
		}
		if (data === "\x0e" || data === "\x10") {
			this.#detailOffset = Math.max(
				0,
				Math.min(
					this.#detailLength - this.#detailCapacity,
					this.#detailOffset + (data === "\x0e" ? this.#detailCapacity : -this.#detailCapacity),
				),
			);
			return;
		}
		const ids = this.#ids();
		const index = ids.indexOf(this.#selected);
		if (
			matchesSelectorKey(data, "up") ||
			matchesSelectorKey(data, "down") ||
			matchesSelectorKey(data, "pageUp") ||
			matchesSelectorKey(data, "pageDown")
		) {
			const delta = matchesSelectorKey(data, "pageUp")
				? -this.#pageSize
				: matchesSelectorKey(data, "pageDown")
					? this.#pageSize
					: matchesSelectorKey(data, "up")
						? -1
						: 1;
			this.#selected = ids[Math.max(0, Math.min(ids.length - 1, index + delta))];
			this.#detailOffset = 0;
			return;
		}
		const keys = getKeybindings();
		const actions = keys.getDefinition("app.context.actions")
			? keys.matches(data, "app.context.actions")
			: data === "\x0f";
		if (matchesSelectorKey(data, "confirm") || actions) {
			const choice = this.#filtered().find(choice => choiceIdentity(choice) === this.#selected);
			if (choice) {
				if (choice.error) return;
				this.done({
					target: choice.target,
					action: actions ? "actions" : "activate",
					scope: choice.scope,
					origin: choice.context?.apiUrl,
				});
			} else if (actions) return;
			else if (this.#selected === "clear") {
				this.#search.setValue("");
				this.#ensureSelection();
			} else this.done({ action: this.#selected as "create" | "manage" });
			return;
		}
		this.#search.handleInput(data);
		this.#ensureSelection();
	}
}

/** Small shared adapter for guided text input and action choices. */
export class ContextInput extends Container {
	#input = new Input();
	constructor(
		private title: string,
		private detail: string,
		value: string,
		masked: boolean,
		private done: (value?: string) => void,
		private rows: () => number = () => process.stdout.rows || 24,
	) {
		super();
		this.#input.setValue(value);
		this.#input.setMasked(masked);
	}
	override render(width: number): string[] {
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			"",
			[],
			this.#input.render(Math.max(1, width - 6)).map(line => selectorCompactRow(line)),
			[this.detail],
			["Enter: continue", selectorCancelHint("back")],
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) this.done();
		else if (matchesSelectorKey(data, "confirm")) this.done(this.#input.getValue());
		else this.#input.handleInput(data);
	}
}

export class ContextMenu extends Container {
	#selected = 0;
	constructor(
		private title: string,
		private options: string[],
		private done: (index?: number) => void,
		private rows: () => number = () => process.stdout.rows || 24,
	) {
		super();
	}
	override render(width: number): string[] {
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			"",
			[],
			this.options.map((label, index) => selectorCompactRow(label, index === this.#selected)),
			[],
			[
				`${selectorKeys("up")}/${selectorKeys("down")}: navigate · ${selectorKeys("confirm")}: select`,
				selectorCancelHint("back"),
			],
			{ selectedBodyIndex: this.#selected },
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) this.done();
		else if (matchesSelectorKey(data, "confirm")) this.done(this.#selected);
		else if (matchesSelectorKey(data, "up")) this.#selected = Math.max(0, this.#selected - 1);
		else if (matchesSelectorKey(data, "down")) this.#selected = Math.min(this.options.length - 1, this.#selected + 1);
	}
}
