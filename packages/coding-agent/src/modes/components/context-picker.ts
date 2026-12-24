import { Container, getKeybindings, Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { formatKeyHints } from "../../config/keybindings";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import type { ContextTarget } from "../../services/xcsh-context";
import { theme } from "../theme/theme";
import { type ContextProfileChoice, cleanProfileText, contextProfileRows } from "./context-profile-display";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	SelectorGroupSelection,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorNavigationHint,
	selectorPickerHints,
	selectorProse,
	selectorRow,
} from "./selector-frame";

export type ContextPickerChoice = ContextProfileChoice;

const commandLabels = {
	create: "Create profile",
	manage: "Manage profiles",
	clear: "Clear search",
	actions: "Profile actions",
} as const;
type PickerCommand = keyof typeof commandLabels;

export type ContextPickerResult =
	| { target: ContextTarget; action: "activate" | "actions"; scope?: XcTenantScope; origin?: string }
	| { action: "create" | "manage" };

export interface ContextPickerState {
	search: string;
	searchCursor: number;
	focus: "profiles" | "commands";
	profile?: string;
	command: PickerCommand;
}

export function contextActionsKey(): string {
	const keys = getKeybindings();
	return keys.getDefinition("app.context.actions") ? formatKeyHints(keys.getKeys("app.context.actions")) : "Ctrl+O";
}

export class ContextPicker extends Container {
	#search = new Input();

	#profiles: ReturnType<typeof contextProfileRows>;
	#selection: SelectorGroupSelection<string, PickerCommand>;
	#closed = false;
	#details = new SelectorDetailPager();
	#suggestedTarget?: ContextTarget;

	get focused(): boolean {
		return this.#search.focused;
	}

	set focused(focused: boolean) {
		this.#search.focused = focused;
	}

	constructor(
		choices: ContextPickerChoice[],
		private readonly active: ContextTarget | null,
		private readonly done: (value?: ContextPickerResult) => void,
		private readonly rows: () => number = () => process.stdout.rows || 24,
		state?: ContextPickerState,
		private readonly directoryWarnings: string[] = [],
		private readonly activeManagedTenantId?: string,
	) {
		super();
		this.#profiles = contextProfileRows(choices, this.active, this.activeManagedTenantId, this.#suggestedTarget);
		const profile = this.#profiles.find(row => row.active) ?? this.#profiles[0];
		this.#selection = new SelectorGroupSelection({
			group: state?.focus === "commands" ? "actions" : "results",
			result: state?.profile ?? profile?.key,
			action: state?.command ?? "create",
		});
		if (state) {
			this.#search.setValue(state.search);
			this.#search.setCursorPosition(state.searchCursor);
		}
	}

	get state(): ContextPickerState {
		const { ids, commands } = this.#view();
		const { group } = this.#selection.state;
		return {
			search: this.#search.getValue(),
			searchCursor: this.#search.getCursorPosition(),
			focus: group === "results" ? "profiles" : "commands",
			profile: this.#selection.result(ids),
			command: this.#selection.action(commands) ?? "create",
		};
	}

	setSuggestedTarget(target: ContextTarget | undefined): void {
		this.#suggestedTarget = target;
		this.refresh(this.#profiles.map(row => row.choice));
	}

	refresh(choices: ContextPickerChoice[]): void {
		this.#profiles = contextProfileRows(choices, this.active, this.activeManagedTenantId, this.#suggestedTarget);
	}

	#view() {
		const query = cleanProfileText(this.#search.getValue()).toLowerCase();
		const profiles = this.#profiles.filter(row => row.search.some(value => value.includes(query)));
		const ids = profiles.map(row => row.key);
		const id = this.#selection.result(ids);
		const profile = profiles.find(row => row.key === id);
		const commands: PickerCommand[] = ["create", "manage"];
		if (query) commands.push("clear");
		if (profile?.available) commands.push("actions");
		const recovery = profile && !profile.available ? "manage" : undefined;
		if (!ids.length && this.#selection.state.group === "results") {
			this.#selection = new SelectorGroupSelection({ group: "actions", action: query ? "clear" : "create" });
		}
		return { profiles, ids, profile, commands, recovery };
	}

	override render(width: number): string[] {
		const height = this.rows();
		const inner = selectorFrameContentWidth(width);
		const { profiles, ids, profile, commands, recovery } = this.#view();
		const command = this.#selection.action(commands);
		const profileFocused = this.#selection.state.group === "results";
		if (width < 4 || height < 4) {
			return height > 0 ? [truncateToWidth("Choose a profile", width)] : [];
		}
		const warnings = this.directoryWarnings
			.flatMap(warning => wrapTextWithAnsi(theme.fg("warning", cleanProfileText(warning)), inner))
			.slice(0, Math.max(0, Math.floor((height - 16) / 3)));
		const body = profiles.map(row => selectorRow([row.summary], [inner - 2], profileFocused && row === profile));
		const primary = profileFocused
			? profile?.available
				? profile.choice.context?.delegatedAccess && !profile.choice.scope
					? "choose tenant"
					: "use profile"
				: undefined
			: "select";
		return selectorFrame(
			width,
			height,
			"Choose a profile",
			"",
			[...this.#search.render(inner, "Search: "), ...warnings],
			body.length ? body : [selectorProse(this.#search.getValue() ? "No matches" : "No saved profiles", "muted")],
			profile
				? [
						...(recovery ? ["Press Tab and choose Manage profiles to repair this connection."] : []),
						...profile.details,
					]
				: [],
			selectorPickerHints(primary, commands.length > 0, this.#search.getValue() ? "clear search" : "close"),
			{
				bodyHeading: "Saved profiles",
				selectedBodyIndex: profile ? ids.indexOf(profile.key) : undefined,
				detailPager: this.#details,
				actions: commands.map(value =>
					selectorRow(
						[value === "actions" ? `${commandLabels.actions} · ${contextActionsKey()}` : commandLabels[value]],
						[inner - 2],
						!profileFocused && command === value,
					),
				),
			},
		);
	}

	#finish(value?: ContextPickerResult): void {
		this.#closed = true;
		this.done(value);
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		const { ids, profile, commands } = this.#view();
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selection.focusResults();
			} else this.#finish();
			return;
		}
		if (this.#details.handleInput(data) || this.#selection.handleInput(data, ids, commands)) return;

		const keys = getKeybindings();
		const shortcut = keys.getDefinition("app.context.actions")
			? keys.matches(data, "app.context.actions")
			: matchesKey(data, "ctrl+o");
		if (matchesSelectorKey(data, "confirm") || shortcut) {
			const command = this.#selection.state.group === "actions" ? this.#selection.action(commands) : undefined;
			if (shortcut || !command || command === "actions") {
				const choice = profile?.choice;
				if (!profile?.available || !choice?.context) return;
				this.#finish({
					target: choice.target,
					action: shortcut || command === "actions" ? "actions" : "activate",
					scope: choice.scope,
					origin: choice.context.apiUrl,
				});
			} else if (command === "clear") {
				this.#search.setValue("");
				this.#selection.focusResults();
			} else this.#finish({ action: command });
			return;
		}
		const before = this.#search.getValue();
		this.#search.handleInput(data);
		if (this.#search.getValue() !== before) this.#selection.focusResults();
	}
}

/** Small shared adapter for guided text input and action choices. */
export class ContextInput extends Container {
	#input = new Input();

	get focused(): boolean {
		return this.#input.focused;
	}

	set focused(focused: boolean) {
		this.#input.focused = focused;
	}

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
			this.detail,
			[],
			this.#input.render(selectorFrameContentWidth(width)).map(line => selectorCompactRow(line)),
			[],
			[selectorNavigationHint("continue"), selectorCancelHint("back")],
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
		const inner = selectorFrameContentWidth(width);
		let selectedStart = 0;
		let selectedEnd = 0;
		const body = this.options.flatMap((label, index) => {
			const selected = index === this.#selected;
			const lines = wrapTextWithAnsi(label, Math.max(1, inner - 2));
			if (index < this.#selected) selectedStart += lines.length;
			if (selected) selectedEnd = selectedStart + lines.length - 1;
			return lines.map((line, i) =>
				selectorCompactRow((selected && i === 0 ? `${theme.nav.cursor} ` : "  ") + line, selected),
			);
		});
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			"",
			[],
			body,
			[],
			[selectorNavigationHint(), selectorCancelHint("back")],
			{ selectedBodyIndex: selectedStart, selectedBodyEndIndex: selectedEnd },
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) this.done();
		else if (matchesSelectorKey(data, "confirm")) this.done(this.#selected);
		else if (matchesSelectorKey(data, "up")) this.#selected = Math.max(0, this.#selected - 1);
		else if (matchesSelectorKey(data, "down")) this.#selected = Math.min(this.options.length - 1, this.#selected + 1);
	}
}
